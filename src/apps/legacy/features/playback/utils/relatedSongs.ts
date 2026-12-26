import { BaseItemKind } from '@jellyfin/sdk/lib/generated-client/models/base-item-kind';

import { TICKS_PER_SECOND } from 'constants/time';
import type { ItemDto } from 'types/base/models/item-dto';

/** A song the picks should be similar to. */
export interface RelatedSongSeed {
    /** Songs similar to the seed, the closest match first. */
    matches: ItemDto[]
    /** How much this seed counts compared to the others. */
    weight: number
}

/** A song the picks should be different from. */
export interface SkippedSong {
    song: ItemDto
    /** Songs similar to the skipped song, the closest match first. */
    matches: ItemDto[]
}

export interface PickRelatedSongsOptions {
    seeds: RelatedSongSeed[]
    skipped?: SkippedSong[]
    /** The number of songs to pick. */
    count: number
    /** The play queue, in order. */
    queue: ItemDto[]
    /** Other songs that should not be picked, such as those played earlier. */
    exclude?: ItemDto[]
    now?: number
    random?: () => number
}

/** The number of top scoring songs each pick is drawn from. */
const POOL_SIZE = 10;
/** The position in a list of matches at which a song is worth half as much as the first. */
const HALF_SCORE_POSITION = 15;
/** Matches after this position have too little in common with the seed. */
const MAX_POSITION = 80;
/** The number of preceding songs whose artists are avoided. */
const ARTIST_DISTANCE = 3;
const PREVIOUS_ARTIST_FACTOR = 0.15;
const RECENT_ARTIST_FACTOR = 0.4;
const RECENTLY_PLAYED_FACTOR = 0.3;
const RECENTLY_PLAYED_MS = 24 * 60 * 60 * 1000;

/** How much of its score the closest match of a skipped song loses. */
const SKIPPED_MATCH_PENALTY = 0.85;
const SKIPPED_ARTIST_FACTOR = 0.4;
/** Songs that keep less of their score than this are too similar to the skipped songs. */
const MIN_SKIPPED_FACTOR = 0.6;

const MIN_DURATION_TICKS = 60 * TICKS_PER_SECOND;
const MIN_INTERLUDE_DURATION_TICKS = 150 * TICKS_PER_SECOND;

const ALTERNATE_VERSION = /\b(?:karaoke|instrumentals?|sing[- ]?along|backing track)\b/i;
const INTERLUDE = /^\W*(?:intro|interlude|outro|skit)\b/i;

const ACCENTS = /[\u0300-\u036f]/g;
const PUNCTUATION = /[\s!-/:-@[-`{-~\u00a1-\u00bf\u2000-\u206f\u3000-\u303f]+/g;

/** Lower cases text and removes accents and punctuation. */
const normalize = (text: string) => text
    .normalize('NFKD')
    .replace(ACCENTS, '')
    .toLowerCase()
    .replace(PUNCTUATION, ' ')
    .trim();

export const isSong = <T extends ItemDto>(item?: T | null): item is T => (
    // Theme songs are also audio items, but they have an extra type
    item?.Type === BaseItemKind.Audio && !item.ExtraType && !!item.Id
);

/** Gets a name for the main artist that is the same for different spellings. */
export const getArtistKey = (item: ItemDto) => {
    const name = item.Artists?.[0] || item.AlbumArtist || '';
    // Tags often list every artist in one name
    const mainArtist = name.split(/[,;&]|\b(?:feat|featuring|ft)\b/i)[0];
    return normalize(mainArtist || name).replace(/^the /, '');
};

/** Gets a name that is the same for different versions of a song by the same artist. */
export const getSongKey = (item: ItemDto) => {
    const name = item.Name || '';
    const title = normalize(name.replace(/\([^()]*\)|\[[^[\]]*\]/g, ' ').replace(/\b(?:feat|featuring|ft)\b.*$/i, ''));
    return `${getArtistKey(item)}|${title || normalize(name)}`;
};

const isUnsuitable = (item: ItemDto) => {
    const name = item.Name || '';

    if (ALTERNATE_VERSION.test(name)) return true;
    if (item.RunTimeTicks == null) return false;

    return item.RunTimeTicks < MIN_DURATION_TICKS
        || (INTERLUDE.test(name) && item.RunTimeTicks < MIN_INTERLUDE_DURATION_TICKS);
};

const isRecentlyPlayed = (item: ItemDto, now: number) => {
    const lastPlayed = item.UserData?.LastPlayedDate;
    return !!lastPlayed && now - Date.parse(lastPlayed) < RECENTLY_PLAYED_MS;
};

const getArtistFactor = (artist: string, precedingArtists: string[]) => {
    if (!artist) return 1;
    if (precedingArtists[precedingArtists.length - 1] === artist) return PREVIOUS_ARTIST_FACTOR;
    return precedingArtists.includes(artist) ? RECENT_ARTIST_FACTOR : 1;
};

/** Gets how alike a song is to the one that a list of matches is for, from 0 to 1. */
const getSimilarity = (position: number) => 1 / (1 + position / HALF_SCORE_POSITION);

/** Gets the share of its score that a song keeps given the songs that were skipped. */
const getSkippedFactor = (item: ItemDto, skipped: SkippedSong[]) => {
    const artist = getArtistKey(item);

    return skipped.reduce((factor, { song, matches }) => {
        const position = matches.findIndex(({ Id }) => Id === item.Id);
        const matchFactor = position === -1 || position >= MAX_POSITION ?
            1 : 1 - SKIPPED_MATCH_PENALTY * getSimilarity(position);
        const artistFactor = artist && artist === getArtistKey(song) ? SKIPPED_ARTIST_FACTOR : 1;

        return factor * Math.min(matchFactor, artistFactor);
    }, 1);
};

export const isSimilarToSkipped = (item: ItemDto, skipped: SkippedSong[]) => (
    getSkippedFactor(item, skipped) < MIN_SKIPPED_FACTOR
);

/** Scores every suitable match by its position in the lists it appears in. */
const scoreMatches = ({ seeds, skipped = [], queue, exclude = [], now = Date.now() }: PickRelatedSongsOptions) => {
    const usedIds = new Set<string | null | undefined>();
    const usedKeys = new Set<string>();
    for (const item of [...queue, ...exclude]) {
        usedIds.add(item.Id);
        usedKeys.add(getSongKey(item));
    }

    const scores = new Map<string, { item: ItemDto, score: number }>();
    for (const { matches, weight } of seeds) {
        matches.slice(0, MAX_POSITION).forEach((item, position) => {
            if (!isSong(item) || usedIds.has(item.Id) || usedKeys.has(getSongKey(item)) || isUnsuitable(item)) return;

            const score = weight * getSimilarity(position);
            const existing = scores.get(item.Id!);
            if (existing) {
                existing.score += score;
            } else {
                scores.set(item.Id!, { item, score });
            }
        });
    }

    return Array.from(scores.values(), ({ item, score }) => ({
        item,
        score: score * getSkippedFactor(item, skipped) * (isRecentlyPlayed(item, now) ? RECENTLY_PLAYED_FACTOR : 1)
    }));
};

/**
 * Picks songs to play after the current queue.
 *
 * Close matches are the most likely picks, but there is some chance involved so the same song is not always followed
 * by the same songs. Artists are spread out unless there is little else to choose from, and songs that are similar to
 * the skipped ones are less likely.
 */
export const pickRelatedSongs = (options: PickRelatedSongsOptions): ItemDto[] => {
    const { queue, count, random = Math.random } = options;
    let precedingArtists = queue.slice(-ARTIST_DISTANCE).map(getArtistKey);
    const picks: ItemDto[] = [];
    let candidates = scoreMatches(options);

    while (picks.length < count && candidates.length) {
        const artists = precedingArtists;
        const pool = candidates
            .map(({ item, score }) => ({
                item,
                chance: (score * getArtistFactor(getArtistKey(item), artists)) ** 2
            }))
            .sort((a, b) => b.chance - a.chance)
            .slice(0, POOL_SIZE);

        let remaining = random() * pool.reduce((total, { chance }) => total + chance, 0);
        const { item: pick } = pool.find(({ chance }) => {
            remaining -= chance;
            return remaining < 0;
        }) ?? pool[0];

        picks.push(pick);
        precedingArtists = [...precedingArtists, getArtistKey(pick)].slice(-ARTIST_DISTANCE);

        const pickKey = getSongKey(pick);
        candidates = candidates.filter(({ item }) => getSongKey(item) !== pickKey);
    }

    return picks;
};
