import { beforeEach, describe, expect, it } from 'vitest';

import PlayQueueManager from './playqueuemanager';

const items = (...ids) => ids.map(Id => ({ Id }));

describe('PlayQueueManager', () => {
    let queue;

    const ids = () => queue.getPlaylist().map(({ Id }) => Id);
    const start = (index, ...songs) => {
        queue.setPlaylist(items(...songs));
        queue.setPlaylistIndex(index);
    };

    beforeEach(() => {
        queue = new PlayQueueManager();
    });

    it('Should queue items at the end', () => {
        start(0, 'a', 'b');
        queue.queue(items('c', 'd'));
        expect(ids()).toEqual(['a', 'b', 'c', 'd']);
    });

    it('Should keep related songs after items the user queues', () => {
        start(0, 'a');
        queue.queueRelated(items('r1', 'r2'));
        queue.queue(items('b'));
        queue.queue(items('c'));
        queue.queueNext(items('next'));
        expect(ids()).toEqual(['a', 'next', 'b', 'c', 'r1', 'r2']);
    });

    it('Should queue items right after a related song that is playing', () => {
        start(0, 'a');
        queue.queueRelated(items('r1', 'r2', 'r3'));
        queue.setPlaylistIndex(2);
        queue.queue(items('b'));
        expect(ids()).toEqual(['a', 'r1', 'r2', 'b', 'r3']);
        expect(queue.getRelatedSongsIndex()).toBe(4);
    });

    it('Should keep related songs at the end when shuffling', () => {
        start(1, 'a', 'b', 'c', 'd');
        queue.queueRelated(items('r1', 'r2'));
        queue.setShuffleMode('Shuffle');
        expect(ids()[0]).toBe('b');
        expect(ids().slice(1, 4).sort()).toEqual(['a', 'c', 'd']);
        expect(ids().slice(4)).toEqual(['r1', 'r2']);

        queue.setShuffleMode('Sorted');
        expect(ids()).toEqual(['a', 'b', 'c', 'd', 'r1', 'r2']);
    });

    it('Should shuffle into every possible order equally often', () => {
        const runs = 6000;
        const counts = {};
        for (let i = 0; i < runs; i++) {
            start(0, 'playing', 'a', 'b', 'c');
            queue.setShuffleMode('Shuffle');
            const order = ids().join(' ');
            counts[order] = (counts[order] || 0) + 1;
        }

        expect(Object.keys(counts)).toHaveLength(6);
        expect(Object.keys(counts).every(order => order.startsWith('playing '))).toBe(true);
        // Each order is expected 1000 times with a standard deviation of 29
        for (const count of Object.values(counts)) {
            expect(count).toBeGreaterThan(800);
            expect(count).toBeLessThan(1200);
        }
    });

    it('Should keep items added while shuffled when shuffle is turned off', () => {
        start(1, 'a', 'b', 'c');
        queue.setShuffleMode('Shuffle');
        queue.queueRelated(items('r1'));
        queue.queue(items('d'));
        queue.queueNext(items('next'));
        expect(ids()[1]).toBe('next');

        queue.setShuffleMode('Sorted');
        expect(ids()).toEqual(['a', 'b', 'next', 'c', 'd', 'r1']);
        expect(queue.getCurrentItem().Id).toBe('b');
    });

    it('Should not restore an old playlist when shuffle is turned off', () => {
        start(0, 'a', 'b', 'c');
        queue.setShuffleMode('Shuffle');
        start(0, 'x', 'y');
        expect(queue.getShuffleMode()).toBe('Sorted');
        expect(ids()).toEqual(['x', 'y']);
    });

    it('Should not restore cleared items when shuffle is turned off', () => {
        start(0, 'a', 'b', 'c');
        queue.setShuffleMode('Shuffle');
        queue.clearPlaylist();
        queue.setShuffleMode('Sorted');
        expect(ids()).toEqual(['a']);
    });
});
