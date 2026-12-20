import { describe, it, expect } from 'vitest';
import {
	countPlaylistSegments,
	maxAheadSegments,
	segmentsToPrune,
	throttleAction
} from './throttle.js';

const isSegment = (name: string) => /^seg_\d{5}\.m4s$/.test(name);

describe('maxAheadSegments', () => {
	it('returns 0 for an unlimited or invalid budget and rounds partial segments up', () => {
		expect(maxAheadSegments(0, 3)).toBe(0);
		expect(maxAheadSegments(-5, 3)).toBe(0);
		expect(maxAheadSegments(60, 3)).toBe(20);
		expect(maxAheadSegments(7, 6)).toBe(2);
		expect(maxAheadSegments(3, 3)).toBe(1);
		expect(maxAheadSegments(5, 0)).toBe(5);
	});
});

describe('throttleAction', () => {
	it('runs while below the ahead limit and pauses at it', () => {
		const limit = 3;
		// No request yet: segment 0 is the reference, so 3 produced = 2 ahead.
		expect(
			throttleAction({ producedSegments: 2, lastRequestedSegment: 0, maxAheadSegments: limit })
		).toBe('run');
		expect(
			throttleAction({ producedSegments: 3, lastRequestedSegment: 0, maxAheadSegments: limit })
		).toBe('run');
		expect(
			throttleAction({ producedSegments: 4, lastRequestedSegment: 0, maxAheadSegments: limit })
		).toBe('pause');
		// The player advances one segment: ahead drops to 2, so it runs again.
		expect(
			throttleAction({ producedSegments: 4, lastRequestedSegment: 1, maxAheadSegments: limit })
		).toBe('run');
	});

	it('never pauses with an unlimited budget', () => {
		expect(
			throttleAction({ producedSegments: 5000, lastRequestedSegment: 0, maxAheadSegments: 0 })
		).toBe('run');
	});
});

describe('countPlaylistSegments', () => {
	it('counts only segment URI lines', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-VERSION:7',
			'#EXT-X-MAP:URI="init.mp4"',
			'#EXTINF:3.003000,',
			'seg_00000.m4s',
			'#EXTINF:3.003000,',
			'seg_00001.m4s'
		].join('\n');
		expect(countPlaylistSegments(playlist, isSegment)).toBe(2);
		expect(countPlaylistSegments('#EXTM3U\n', isSegment)).toBe(0);
	});
});

describe('segmentsToPrune', () => {
	it('keeps the backlog behind the last requested segment and respects the floor', () => {
		expect(segmentsToPrune(20, 0, 15)).toEqual([0, 1, 2, 3, 4]);
		expect(segmentsToPrune(20, 3, 15)).toEqual([3, 4]);
		expect(segmentsToPrune(10, 0, 15)).toEqual([]);
		expect(segmentsToPrune(0, 0, 15)).toEqual([]);
	});
});
