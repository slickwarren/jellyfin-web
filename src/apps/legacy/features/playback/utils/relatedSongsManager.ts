import { ImageType } from '@jellyfin/sdk/lib/generated-client/models/image-type';
import { getInstantMixApi } from '@jellyfin/sdk/lib/utils/api/instant-mix-api';

import type { PlaybackManager } from 'components/playback/playbackmanager';
import { TICKS_PER_MILLISECOND } from 'constants/time';
import { ServerConnections } from 'lib/jellyfin-apiclient';
import { currentSettings as userSettings } from 'scripts/settings/userSettings';
import type { ItemDto } from 'types/base/models/item-dto';
import type { PlayerPlugin } from 'types/plugin';
import type { Event } from 'utils/events';

import { PlaybackSubscriber } from './playbackSubscriber';
import { isSong, pickRelatedSongs } from './relatedSongs';

interface QueueItem extends ItemDto {
    PlaylistItemId?: string
    /** The song was added to the queue automatically. */
    IsRelatedSong?: boolean
}

/** The number of songs to keep lined up after the current one. */
const UPCOMING_SONGS = 3;
/** The number of songs chosen by the user, from the end of the queue, that the picks are based on. */
const CHOSEN_SEEDS = 3;
/** The number of related songs the user has listened to that also influence the picks. */
const LISTENED_SEEDS = 2;
const LISTENED_SEED_WEIGHT = 0.4;
const MAX_LISTENED_SONGS = 50;
const MATCHES_PER_SEED = 100;

const MAX_CACHED_MATCHES = 20;
/** Picked songs are not picked again until this many others have been. */
const MAX_PICKED_SONGS = 200;
/** The number of picked songs that are still avoided if there is nothing else left. */
const MIN_PICKED_SONGS = 20;

const RETRY_DELAY_MS = 15000;
/** How long to wait for the related songs. */
const REQUEST_TIMEOUT_MS = 20 * 1000;
/** A song that played for this long, or for half its duration, was not skipped. */
const LISTENED_MS = 4 * 60 * 1000;

/** Keeps songs that are similar to what the user chose lined up at the end of the queue. */
class RelatedSongsManager extends PlaybackSubscriber {
    private readonly matches = new Map<string, Promise<ItemDto[]>>();
    private currentSong?: ItemDto;
    private currentTime = 0;
    private listenedIds: string[] = [];
    private pickedSongs: ItemDto[] = [];
    private retryTime?: number;
    private updateId = 0;

    onPlaybackStart(_e: Event, player: PlayerPlugin) {
        this.rememberListenedSong();

        const item = this.playbackManager.currentItem(player) as ItemDto | null;
        this.currentSong = isSong(item) ? item : undefined;
        this.currentTime = 0;

        void this.addRelatedSongs();
    }

    onPlaybackStop() {
        // Ignore the result of any request for the song that stopped
        this.updateId++;
        this.retryTime = undefined;
    }

    onPlayerTimeUpdate() {
        if (!this.currentSong) return;

        this.currentTime = this.playbackManager.currentTime(this.player) || this.currentTime;

        if (this.retryTime && Date.now() >= this.retryTime) {
            void this.addRelatedSongs();
        }
    }

    onPlayerRepeatModeChange() {
        if (!this.canAddSongs()) return;

        if (this.playbackManager.getRepeatMode(this.player) === 'RepeatAll') {
            // Only repeat what the user chose
            this.playbackManager.removeUpcomingRelatedSongs(this.player);
        } else {
            void this.addRelatedSongs();
        }
    }

    private canAddSongs() {
        return !!this.player
            && !!this.currentSong
            && userSettings.enableRelatedSongs()
            && this.playbackManager.canQueueRelatedSongs(this.player);
    }

    private rememberListenedSong() {
        const song = this.currentSong;
        if (!song) return;

        const duration = (song.RunTimeTicks || 0) / TICKS_PER_MILLISECOND;
        if (this.currentTime >= Math.min(LISTENED_MS, duration / 2)) {
            this.listenedIds = [...this.listenedIds, song.Id!].slice(-MAX_LISTENED_SONGS);
        }
    }

    private async addRelatedSongs() {
        const updateId = ++this.updateId;
        this.retryTime = undefined;

        if (!this.canAddSongs() || this.getMissingCount() <= 0) return;

        const seeds = this.getSeeds();
        const results = await Promise.all(seeds.map(async ({ song, weight }) => {
            try {
                return { matches: await this.getMatches(song), weight };
            } catch (err) {
                console.error('[RelatedSongsManager] failed to get songs related to', song.Name, err);
                return null;
            }
        }));

        // Playback may have moved on while waiting
        if (updateId !== this.updateId || !this.canAddSongs()) return;

        const count = this.getMissingCount();
        if (count <= 0) return;

        const options = {
            seeds: results.filter(result => result !== null),
            count,
            queue: this.getQueue()
        };
        let picks = pickRelatedSongs({ ...options, exclude: this.pickedSongs });
        if (!picks.length) {
            picks = pickRelatedSongs({ ...options, exclude: this.pickedSongs.slice(-MIN_PICKED_SONGS) });
        }

        if (picks.length) {
            this.pickedSongs = [...this.pickedSongs, ...picks].slice(-MAX_PICKED_SONGS);
            // The matches are reused, so do not add the same objects to the queue
            this.playbackManager.queueRelatedSongs(picks.map(song => ({ ...song })), this.player);
        } else if (results.includes(null)) {
            this.retryTime = Date.now() + RETRY_DELAY_MS;
        }
    }

    private getQueue(): QueueItem[] {
        return this.playbackManager.getLocalPlaylist();
    }

    private getMissingCount() {
        if (this.playbackManager.getRepeatMode(this.player) === 'RepeatAll') return 0;

        const upcomingCount = this.getQueue().length - 1 - this.playbackManager.getCurrentPlaylistIndex(this.player);
        return UPCOMING_SONGS - upcomingCount;
    }

    /** Gets the songs to base the picks on. The songs the user chose count more than those that were picked. */
    private getSeeds() {
        const songs = this.getQueue().filter(isSong);
        const chosenSongs = songs
            .filter(({ IsRelatedSong }) => !IsRelatedSong)
            .slice(-CHOSEN_SEEDS);
        const listenedSongs = songs
            .filter(({ Id, IsRelatedSong }) => IsRelatedSong && this.listenedIds.includes(Id!))
            .slice(-LISTENED_SEEDS);

        return [
            ...chosenSongs.map(song => ({ song, weight: 1 / chosenSongs.length })),
            ...listenedSongs.map(song => ({ song, weight: LISTENED_SEED_WEIGHT }))
        ];
    }

    private getMatches(song: ItemDto) {
        const userId = ServerConnections.getApiClient(song.ServerId!)?.getCurrentUserId();
        // Users can have access to different songs
        const key = `${userId}:${song.Id}`;
        let matches = this.matches.get(key);

        if (!matches) {
            matches = this.fetchMatches(song, userId);
            matches.catch(() => this.matches.delete(key));

            this.matches.set(key, matches);
            if (this.matches.size > MAX_CACHED_MATCHES) {
                this.matches.delete(this.matches.keys().next().value!);
            }
        }

        return matches;
    }

    private async fetchMatches(song: ItemDto, userId?: string) {
        const api = ServerConnections.getApi(song.ServerId!);
        if (!api || !userId) throw new Error('No connection to the server');

        const { data } = await getInstantMixApi(api).getInstantMixFromItem({
            itemId: song.Id!,
            userId,
            limit: MATCHES_PER_SEED,
            // Plugins that replace the instant mix may leave these out unless they are requested
            enableUserData: true,
            enableImages: true,
            imageTypeLimit: 1,
            enableImageTypes: [ ImageType.Primary, ImageType.Backdrop, ImageType.Thumb ]
        }, {
            // A request can stall when a phone changes networks
            timeout: REQUEST_TIMEOUT_MS
        });

        return (data.Items ?? []) as ItemDto[];
    }
}

export const bindRelatedSongsManager = (playbackManager: PlaybackManager) => new RelatedSongsManager(playbackManager);
