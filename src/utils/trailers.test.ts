import { describe, expect, it } from 'vitest';

import { getRemoteTrailerItems } from './trailers';

const trailer = (id: string) => ({ Name: `Trailer ${id}`, Url: `https://www.youtube.com/watch?v=${id}` });

describe('getRemoteTrailerItems', () => {
    it('queues only the first remote trailer, not every one the item has', () => {
        const items = getRemoteTrailerItems({
            Name: 'Moana',
            RemoteTrailers: [trailer('first'), trailer('second'), trailer('third')]
        }, 'server1');

        expect(items).toEqual([{
            Name: 'Trailer first',
            Url: 'https://www.youtube.com/watch?v=first',
            MediaType: 'Video',
            Type: 'Trailer',
            ServerId: 'server1'
        }]);
    });

    it('names an untitled trailer after the item', () => {
        const items = getRemoteTrailerItems({
            Name: 'Moana',
            RemoteTrailers: [{ Url: 'https://www.youtube.com/watch?v=abc' }]
        }, 'server1');

        expect(items[0].Name).toBe('Moana Trailer');
    });

    it('returns nothing when the item has no remote trailers', () => {
        expect(getRemoteTrailerItems({ Name: 'Moana' }, 'server1')).toEqual([]);
        expect(getRemoteTrailerItems({ Name: 'Moana', RemoteTrailers: [] }, 'server1')).toEqual([]);
    });
});
