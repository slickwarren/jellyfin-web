import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PlayQueueManager from 'components/playback/playqueuemanager';
import type { PlaybackManager } from 'components/playback/playbackmanager';
import type { ItemDto } from 'types/base/models/item-dto';
import Events from 'utils/events';

import { bindRelatedSongsManager } from './relatedSongsManager';

const mocks = vi.hoisted(() => ({
    enabled: true,
    userId: 'user',
    getInstantMixFromItem: vi.fn()
}));

vi.mock('@jellyfin/sdk/lib/utils/api/instant-mix-api', () => ({
    getInstantMixApi: () => ({ getInstantMixFromItem: mocks.getInstantMixFromItem })
}));
vi.mock('lib/jellyfin-apiclient', () => ({
    ServerConnections: {
        getApi: () => ({}),
        getApiClient: () => ({ getCurrentUserId: () => mocks.userId })
    }
}));
vi.mock('scripts/settings/userSettings', () => ({
    currentSettings: { enableRelatedSongs: () => mocks.enabled }
}));

const MINUTE_MS = 60 * 1000;

const song = (id: string, props: Partial<ItemDto> = {}) => ({
    Id: id,
    Name: `Song ${id}`,
    Type: 'Audio',
    Artists: [`Artist ${id}`],
    RunTimeTicks: 3 * MINUTE_MS * 10000,
    ServerId: 'server',
    ...props
} as ItemDto);

const mix = (id: string) => ({
    data: { Items: [song(id), ...Array.from({ length: 30 }, (_, index) => song(`${id}-${index}`))] }
});

/** Uses the real queue, but plays nothing. */
class FakePlaybackManager {
    player = {};
    queue = new PlayQueueManager();
    time = 0;
    canQueue = true;

    getCurrentPlayer = () => this.player;
    currentItem = () => this.queue.getCurrentItem();
    currentTime = () => this.time;
    getCurrentPlaylistIndex = () => this.queue.getCurrentPlaylistIndex();
    getRepeatMode = () => this.queue.getRepeatMode();
    canQueueRelatedSongs = () => this.canQueue;
    getLocalPlaylist = () => this.queue.getPlaylist();
    queueRelatedSongs = (items: ItemDto[]) => this.queue.queueRelated(items);
    getUpcomingRelatedSongs = () => this.queue.getPlaylist().slice(this.queue.getRelatedSongsIndex());
    removeUpcomingRelatedSongs = (_player: unknown, items: ItemDto[] = this.getUpcomingRelatedSongs()) => (
        this.queue.removeFromPlaylist(items.map(({ PlaylistItemId }) => PlaylistItemId))
    );

    ids = () => this.queue.getPlaylist().map(({ Id }: ItemDto) => Id as string);

    async startAt(index: number) {
        this.queue.setPlaylistIndex(index);
        this.time = 0;
        Events.trigger(this, 'playbackstart', [this.player, {}]);
        await vi.advanceTimersByTimeAsync(0);
    }

    private stop() {
        const state = { PlayState: { PositionTicks: this.time * 10000 } };
        Events.trigger(this, 'playbackstop', [{ state }]);
    }

    async play(items: ItemDto[], index = 0) {
        this.stop();
        this.queue.setPlaylist(items);
        await this.startAt(index);
    }

    /** Plays the current song for some time before moving to another one in the queue. */
    async next(listenedMs: number, offset = 1) {
        this.time = listenedMs;
        this.stop();
        await this.startAt(this.getCurrentPlaylistIndex() + offset);
    }

    async setRepeatMode(mode: string) {
        this.queue.setRepeatMode(mode);
        Events.trigger(this.player, 'repeatmodechange');
        await vi.advanceTimersByTimeAsync(0);
    }
}

describe('RelatedSongsManager', () => {
    let manager: FakePlaybackManager;

    const requestedIds = () => mocks.getInstantMixFromItem.mock.calls.map(([{ itemId }]) => itemId);

    beforeEach(() => {
        vi.useFakeTimers();
        mocks.enabled = true;
        mocks.userId = 'user';
        mocks.getInstantMixFromItem.mockReset();
        mocks.getInstantMixFromItem.mockImplementation(({ itemId }) => Promise.resolve(mix(itemId)));
        manager = new FakePlaybackManager();
        bindRelatedSongsManager(manager as unknown as PlaybackManager);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('Should line up three related songs after a single song', async () => {
        await manager.play([song('a')]);
        expect(manager.ids()).toHaveLength(4);
        expect(manager.ids()[0]).toBe('a');
        expect(manager.ids().slice(1).every(id => id.startsWith('a-'))).toBe(true);
        expect(manager.getCurrentPlaylistIndex()).toBe(0);
        expect(mocks.getInstantMixFromItem).toHaveBeenCalledWith(expect.objectContaining({
            itemId: 'a',
            userId: 'user',
            enableUserData: true,
            enableImages: true
        }), expect.anything());
    });

    it('Should keep three songs lined up without repeating any', async () => {
        await manager.play([song('a')]);
        for (let i = 0; i < 20; i++) {
            await manager.next(3 * MINUTE_MS);
            expect(manager.ids()).toHaveLength(manager.getCurrentPlaylistIndex() + 4);
        }
        expect(new Set(manager.ids()).size).toBe(manager.ids().length);
    });

    it('Should only add songs near the end of an album', async () => {
        const album = ['a', 'b', 'c', 'd', 'e'].map(id => song(id));
        await manager.play(album);
        expect(mocks.getInstantMixFromItem).not.toHaveBeenCalled();
        await manager.next(3 * MINUTE_MS);
        expect(manager.ids()).toHaveLength(5);
        await manager.next(3 * MINUTE_MS);
        expect(manager.ids().slice(0, 5)).toEqual(['a', 'b', 'c', 'd', 'e']);
        expect(manager.ids()).toHaveLength(6);
    });

    it('Should be influenced by songs that were listened to but not by skipped songs', async () => {
        await manager.play([song('a')]);
        const [ , skipped, listened ] = manager.ids();
        await manager.next(3 * MINUTE_MS);
        await manager.next(5000);
        await manager.next(2 * MINUTE_MS);
        expect(requestedIds()).toContain(listened);

        for (let i = 0; i < 20; i++) {
            await manager.next(3 * MINUTE_MS);
        }
        // The songs like the skipped one are only used to avoid them
        expect(manager.ids().some(id => id.startsWith(`${skipped}-`))).toBe(false);
    });

    it('Should start over when the user picks another song', async () => {
        await manager.play([song('a')]);
        await manager.next(3 * MINUTE_MS);
        await manager.next(3 * MINUTE_MS);
        mocks.getInstantMixFromItem.mockClear();

        await manager.play([song('b')]);
        expect(requestedIds()).toEqual(['b']);
        expect(manager.ids().slice(1).every(id => id.startsWith('b-'))).toBe(true);
    });

    it('Should not add songs when it is turned off, unsupported or not playing music', async () => {
        mocks.enabled = false;
        await manager.play([song('a')]);
        expect(manager.ids()).toEqual(['a']);

        mocks.enabled = true;
        manager.canQueue = false;
        await manager.play([song('a')]);
        expect(manager.ids()).toEqual(['a']);

        manager.canQueue = true;
        await manager.play([song('theme', { ExtraType: 'ThemeSong' })]);
        await manager.play([song('movie', { Type: 'Movie' })]);
        await manager.play([song('book', { Type: 'AudioBook' })]);
        expect(manager.ids()).toEqual(['book']);
        expect(mocks.getInstantMixFromItem).not.toHaveBeenCalled();
    });

    it('Should only repeat what the user chose', async () => {
        await manager.play([song('a')]);
        await manager.setRepeatMode('RepeatAll');
        expect(manager.ids()).toEqual(['a']);
        await manager.startAt(0);
        expect(manager.ids()).toEqual(['a']);
        await manager.setRepeatMode('RepeatNone');
        expect(manager.ids()).toHaveLength(4);
    });

    it('Should try again after a failed request', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mocks.getInstantMixFromItem.mockRejectedValueOnce(new Error('offline'));
        await manager.play([song('a')]);
        expect(manager.ids()).toEqual(['a']);

        Events.trigger(manager.player, 'timeupdate');
        await vi.advanceTimersByTimeAsync(0);
        expect(manager.ids()).toEqual(['a']);

        await vi.advanceTimersByTimeAsync(15000);
        Events.trigger(manager.player, 'timeupdate');
        await vi.advanceTimersByTimeAsync(0);
        expect(manager.ids()).toHaveLength(4);
    });

    it('Should ignore a slow response for a song that is no longer playing', async () => {
        let respond: ((value: unknown) => void) | undefined;
        mocks.getInstantMixFromItem.mockImplementationOnce(() => new Promise(resolve => {
            respond = resolve;
        }));
        await manager.play([song('a')]);
        await manager.play([song('b')]);
        const queue = manager.ids();
        respond?.(mix('a'));
        await vi.advanceTimersByTimeAsync(0);
        expect(manager.ids()).toEqual(queue);
        expect(queue.slice(1).every(id => id.startsWith('b-'))).toBe(true);
    });

    it('Should set a time limit so that a stalled request is tried again', async () => {
        await manager.play([song('a')]);
        const [, options] = mocks.getInstantMixFromItem.mock.calls[0];
        expect(options?.timeout).toBeGreaterThan(0);
        expect(options?.timeout).toBeLessThanOrEqual(30000);
    });

    it('Should not reuse songs that were found for another user', async () => {
        await manager.play([song('a')]);
        await manager.play([song('a')]);
        expect(requestedIds()).toEqual(['a']);

        mocks.userId = 'other';
        await manager.play([song('a')]);
        expect(requestedIds()).toEqual(['a', 'a']);
        expect(mocks.getInstantMixFromItem.mock.calls[1][0].userId).toBe('other');
    });

    describe('when a related song is skipped', () => {
        /** Matches of a song, with the given ones first. */
        const mixOf = (id: string, ...closest: string[]) => {
            const { data } = mix(id);
            return { data: { Items: [ data.Items[0], ...closest.map(match => song(match)), ...data.Items.slice(1) ] } };
        };

        it('Should replace upcoming songs that are similar to it', async () => {
            await manager.play([song('a')]);
            const [ , skipped, next, similar, ...others ] = manager.ids();
            expect(others).toEqual([]);
            mocks.getInstantMixFromItem.mockImplementation(({ itemId }) => Promise.resolve(
                itemId === skipped ? mixOf(skipped, similar) : mix(itemId)
            ));

            await manager.next(3 * MINUTE_MS);
            const lastBeforeSkip = manager.ids()[4];
            await manager.next(5000);

            expect(requestedIds()).toContain(skipped);
            expect(manager.ids().slice(0, 3)).toEqual(['a', skipped, next]);
            expect(manager.ids()).not.toContain(similar);
            // Other songs that were lined up are kept
            expect(manager.ids()[3]).toBe(lastBeforeSkip);
            expect(manager.ids()).toHaveLength(6);
        });

        it('Should not change the upcoming songs again without another skip', async () => {
            await manager.play([song('a')]);
            const skipped = manager.ids()[1];
            // Everything is similar to the skipped song
            mocks.getInstantMixFromItem.mockImplementation(({ itemId }) => Promise.resolve(
                itemId === skipped ? mix('a') : mix(itemId)
            ));
            await manager.next(3 * MINUTE_MS);
            await manager.next(5000);
            const queue = manager.ids();
            await manager.next(3 * MINUTE_MS);
            expect(manager.ids().slice(0, -1)).toEqual(queue);
        });

        it('Should only replace the related songs if the user queued songs as well', async () => {
            await manager.play([song('a')]);
            const [ , skipped, , similar ] = manager.ids();
            mocks.getInstantMixFromItem.mockImplementation(({ itemId }) => Promise.resolve(
                itemId === skipped ? mixOf(skipped, 'queued', similar) : mix(itemId)
            ));
            await manager.next(3 * MINUTE_MS);
            manager.queue.queue([song('queued')]);
            await manager.next(5000);
            expect(manager.ids().slice(0, 3)).toEqual(['a', skipped, 'queued']);
            expect(manager.ids()).not.toContain(similar);
            expect(manager.ids()).toHaveLength(6);
        });

        it('Should keep lining up songs if the similar songs cannot be loaded', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            await manager.play([song('a')]);
            const skipped = manager.ids()[1];
            mocks.getInstantMixFromItem.mockImplementation(({ itemId }) => (
                itemId === skipped ? Promise.reject(new Error('offline')) : Promise.resolve(mix(itemId))
            ));
            await manager.next(3 * MINUTE_MS);
            await manager.next(5000);
            expect(manager.ids()).toHaveLength(6);
        });
    });

    it('Should not mistake other ways of leaving a song for a skip', async () => {
        await manager.play([song('a')]);
        const queue = manager.ids();
        const [ , second, third, fourth ] = queue;

        // Leaving the song the user chose
        await manager.next(5000);
        expect(manager.ids().slice(0, 4)).toEqual(queue);

        // Going back, and then to a later song
        await manager.next(5000, -1);
        await manager.next(3 * MINUTE_MS, 2);
        expect(requestedIds()).toEqual(['a']);

        // Restarting a song after listening to most of it
        mocks.getInstantMixFromItem.mockImplementation(({ itemId }) => Promise.resolve(
            mix(itemId === third ? 'a' : itemId)
        ));
        const queueBeforeRestart = manager.ids();
        manager.time = 2 * MINUTE_MS;
        Events.trigger(manager.player, 'timeupdate');
        await manager.next(1000);
        expect(manager.ids().slice(0, -1)).toEqual(queueBeforeRestart);

        // An error
        Events.trigger(manager, 'playbackerror', ['error']);
        await manager.next(0);
        expect(requestedIds()).not.toContain(second);
        expect(requestedIds()).not.toContain(fourth);

        // Choosing other music
        const playing = manager.ids()[manager.getCurrentPlaylistIndex()];
        await manager.play([song('b')]);
        expect(requestedIds()).not.toContain(playing);
        expect(requestedIds().pop()).toBe('b');
    });
});
