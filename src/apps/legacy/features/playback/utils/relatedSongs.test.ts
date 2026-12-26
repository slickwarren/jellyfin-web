import { describe, expect, it } from 'vitest';

import type { ItemDto } from 'types/base/models/item-dto';

import {
    getArtistKey, getSongKey, isSimilarToSkipped, isSong, pickRelatedSongs, type PickRelatedSongsOptions
} from './relatedSongs';

const MINUTE = 60 * 10000000;

const song = (id: string, props: Partial<ItemDto> = {}) => ({
    Id: id,
    Name: `Song ${id}`,
    Type: 'Audio',
    Artists: [`Artist ${id}`],
    RunTimeTicks: 3 * MINUTE,
    ...props
} as ItemDto);

const songs = (prefix: string, count: number, props?: Partial<ItemDto>) => (
    Array.from({ length: count }, (_, index) => song(`${prefix}${index}`, props))
);

/** Repeatable random numbers. */
const createRandom = (seed = 1) => () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
};

const ids = (items: ItemDto[]) => items.map(({ Id }) => Id);

describe('isSong', () => {
    it('Should only accept music that is not a theme song', () => {
        expect(isSong(song('a'))).toBe(true);
        expect(isSong(song('a', { ExtraType: 'ThemeSong' }))).toBe(false);
        expect(isSong(song('a', { Type: 'AudioBook' }))).toBe(false);
        expect(isSong(song('a', { Type: 'Movie' }))).toBe(false);
        expect(isSong(null)).toBe(false);
    });
});

describe('getArtistKey', () => {
    it('Should match different spellings of an artist', () => {
        expect(getArtistKey(song('a', { Artists: ['J. Cole'] }))).toBe(getArtistKey(song('b', { Artists: ['J Cole'] })));
        expect(getArtistKey(song('a', { Artists: ['Beyoncé'] }))).toBe(getArtistKey(song('b', { Artists: ['Beyonce'] })));
        expect(getArtistKey(song('a', { Artists: ['The Beatles'] }))).toBe(getArtistKey(song('b', { Artists: ['Beatles'] })));
        expect(getArtistKey(song('a', { Artists: ['Eminem, Joyner Lucas'] }))).toBe('eminem');
        expect(getArtistKey(song('a', { Artists: ['Rita Ora feat. Kylie Cantrall'] }))).toBe('rita ora');
    });

    it('Should fall back to the album artist and support other scripts', () => {
        expect(getArtistKey(song('a', { Artists: [], AlbumArtist: 'Queen' }))).toBe('queen');
        expect(getArtistKey(song('a', { Artists: ['宇多田ヒカル'] }))).not.toBe('');
    });
});

describe('getSongKey', () => {
    it('Should match versions of a song by the same artist only', () => {
        const original = getSongKey(song('a', { Name: 'Style', Artists: ['Taylor Swift'] }));
        expect(getSongKey(song('b', { Name: 'Style (Taylor’s Version)', Artists: ['Taylor Swift'] }))).toBe(original);
        expect(getSongKey(song('c', { Name: 'Style [2022 Remaster]', Artists: ['Taylor Swift'] }))).toBe(original);
        expect(getSongKey(song('d', { Name: 'Style', Artists: ['Someone Else'] }))).not.toBe(original);
    });

    it('Should keep titles that are entirely in parentheses apart', () => {
        expect(getSongKey(song('a', { Name: '(One)', Artists: ['X'] })))
            .not.toBe(getSongKey(song('b', { Name: '(Two)', Artists: ['X'] })));
    });
});

describe('pickRelatedSongs', () => {
    const chosen = song('chosen');

    it('Should pick the requested number of different songs', () => {
        const picks = pickRelatedSongs({ seeds: [{ matches: songs('m', 40), weight: 1 }], count: 3, queue: [chosen] });
        expect(picks).toHaveLength(3);
        expect(new Set(ids(picks)).size).toBe(3);
    });

    it('Should return what is available', () => {
        expect(pickRelatedSongs({ seeds: [], count: 3, queue: [chosen] })).toEqual([]);
        expect(pickRelatedSongs({ seeds: [{ matches: songs('m', 2), weight: 1 }], count: 3, queue: [chosen] })).toHaveLength(2);
    });

    it('Should not pick songs that are queued, excluded or other versions of them', () => {
        const matches = [
            chosen,
            song('version', { Name: 'Song chosen (Live)', Artists: ['Artist chosen'] }),
            song('played'),
            song('ok')
        ];
        const picks = pickRelatedSongs({
            seeds: [{ matches, weight: 1 }],
            count: 4,
            queue: [chosen],
            exclude: [song('played')]
        });
        expect(ids(picks)).toEqual(['ok']);
    });

    it('Should not pick two versions of the same song', () => {
        const matches = [
            song('a', { Name: 'Tune', Artists: ['X'] }),
            song('b', { Name: 'Tune (Remastered)', Artists: ['X'] })
        ];
        expect(pickRelatedSongs({ seeds: [{ matches, weight: 1 }], count: 2, queue: [chosen] })).toHaveLength(1);
    });

    it('Should leave out karaoke versions, short intros and other items', () => {
        const matches = [
            song('karaoke', { Name: 'Ready For It (Karaoke Version)' }),
            song('instrumental', { Name: 'Rap God (Instrumental)' }),
            song('singalong', { Name: 'Your Idol (Sing-Along)' }),
            song('tiny', { RunTimeTicks: 0.5 * MINUTE }),
            song('interlude', { Name: 'Interlude', RunTimeTicks: 2 * MINUTE }),
            song('book', { Type: 'AudioBook' }),
            song('introduction', { Name: 'Introducing Me', RunTimeTicks: 2 * MINUTE }),
            song('long-intro', { Name: 'Intro', RunTimeTicks: 4 * MINUTE }),
            song('unknown-length', { RunTimeTicks: undefined })
        ];
        const picks = pickRelatedSongs({ seeds: [{ matches, weight: 1 }], count: 9, queue: [chosen] });
        expect(ids(picks).sort((a, b) => a!.localeCompare(b!))).toEqual(['introduction', 'long-intro', 'unknown-length']);
    });

    it('Should prefer the closest matches but not always pick the same songs', () => {
        const matches = songs('m', 80);
        const random = createRandom();
        const first = Array.from({ length: 300 }, () => (
            pickRelatedSongs({ seeds: [{ matches, weight: 1 }], count: 1, queue: [chosen], random })[0]
        ));
        const positions = first.map(pick => matches.indexOf(pick));

        expect(Math.max(...positions)).toBeLessThan(10);
        expect(new Set(positions).size).toBeGreaterThan(5);
        expect(positions.filter(p => p < 5).length).toBeGreaterThan(positions.filter(p => p >= 5).length);
    });

    it('Should prefer songs that match the seed with the most weight', () => {
        const random = createRandom();
        let main = 0;
        for (let i = 0; i < 200; i++) {
            const [ pick ] = pickRelatedSongs({
                seeds: [{ matches: songs('main', 40), weight: 1 }, { matches: songs('other', 40), weight: 0.4 }],
                count: 1,
                queue: [chosen],
                random
            });
            if (pick.Id?.startsWith('main')) main++;
        }
        expect(main).toBeGreaterThan(140);
    });

    it('Should spread out artists', () => {
        const matches = [...songs('same', 10, { Artists: ['Artist chosen'] }), ...songs('m', 30)];
        const random = createRandom();
        let backToBack = 0;
        for (let i = 0; i < 200; i++) {
            const picks = pickRelatedSongs({ seeds: [{ matches, weight: 1 }], count: 3, queue: [chosen], random });
            const artists = [chosen, ...picks].map(getArtistKey);
            backToBack += artists.filter((artist, index) => artist === artists[index - 1]).length;
        }
        // 600 transitions, with the closest ten matches all being by the same artist
        expect(backToBack).toBeLessThan(60);
    });

    it('Should still pick songs if every match is by the same artist', () => {
        const matches = songs('same', 5, { Artists: ['Artist chosen'] });
        expect(pickRelatedSongs({ seeds: [{ matches, weight: 1 }], count: 3, queue: [chosen] })).toHaveLength(3);
    });

    it('Should avoid songs that were played in the last day', () => {
        const now = Date.parse('2026-12-26T12:00:00Z');
        const matches = [
            ...songs('recent', 5, { UserData: { LastPlayedDate: '2026-12-26T09:00:00Z' } } as Partial<ItemDto>),
            ...songs('old', 5, { UserData: { LastPlayedDate: '2026-12-01T09:00:00Z' } } as Partial<ItemDto>)
        ];
        const random = createRandom();
        let recent = 0;
        for (let i = 0; i < 200; i++) {
            const [ pick ] = pickRelatedSongs({ seeds: [{ matches, weight: 1 }], count: 1, queue: [chosen], now, random });
            if (pick.Id?.startsWith('recent')) recent++;
        }
        expect(recent).toBeLessThan(50);
    });

    it('Should steer away from songs that are similar to skipped ones', () => {
        const skippedMatches = songs('similar', 5);
        const matches = [...skippedMatches, ...songs('same-artist', 5, { Artists: ['Skipped Artist'] }), ...songs('m', 10)];
        const skipped = [{ song: song('skipped', { Artists: ['Skipped Artist'] }), matches: skippedMatches }];
        const countPicks = (options: Partial<PickRelatedSongsOptions>) => {
            const random = createRandom();
            const picks = Array.from({ length: 300 }, () => (
                pickRelatedSongs({ seeds: [{ matches, weight: 1 }], count: 1, queue: [chosen], random, ...options })[0]
            ));
            return picks.filter(({ Id }) => !Id?.startsWith('m')).length;
        };

        expect(countPicks({})).toBeGreaterThan(280);
        expect(countPicks({ skipped })).toBeLessThan(100);
    });

    it('Should still pick songs if every match is similar to a skipped one', () => {
        const matches = songs('m', 5);
        const skipped = [{ song: song('skipped'), matches }];
        expect(pickRelatedSongs({ seeds: [{ matches, weight: 1 }], skipped, count: 3, queue: [chosen] })).toHaveLength(3);
    });
});

describe('isSimilarToSkipped', () => {
    const matches = songs('m', 80);
    const skipped = [{ song: song('skipped'), matches }];

    it('Should only match close matches and songs by the same artist', () => {
        expect(isSimilarToSkipped(matches[0], skipped)).toBe(true);
        expect(isSimilarToSkipped(matches[10], skipped)).toBe(true);
        expect(isSimilarToSkipped(matches[40], skipped)).toBe(false);
        expect(isSimilarToSkipped(song('other'), skipped)).toBe(false);
        expect(isSimilarToSkipped(song('other', { Artists: ['Artist skipped'] }), skipped)).toBe(true);
        expect(isSimilarToSkipped(matches[0], [])).toBe(false);
    });

    it('Should not see songs without an artist as the same artist', () => {
        const unknown = { Artists: [] };
        expect(isSimilarToSkipped(song('other', unknown), [{ song: song('skipped', unknown), matches: [] }])).toBe(false);
    });
});
