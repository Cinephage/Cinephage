import { describe, expect, it } from 'vitest';
import { detectedEpisodeEnd, formatEpisodeRange, parseEpisodeRange } from './episode-range.js';

describe('parseEpisodeRange', () => {
	it.each([
		['3', { start: 3, end: null }],
		['1-3', { start: 1, end: 3 }],
		[' E01 - E03 ', { start: 1, end: 3 }],
		['4-4', { start: 4, end: null }]
	])('reads "%s"', (input, expected) => {
		expect(parseEpisodeRange(input)).toEqual(expected);
	});

	it.each(['', '0', '3-1', '1-', '1,3', 'abc', '1-99'])('refuses "%s"', (input) => {
		expect(parseEpisodeRange(input)).toBeNull();
	});
});

describe('formatEpisodeRange', () => {
	it('writes a single episode, a range, or nothing', () => {
		expect(formatEpisodeRange(3, null)).toBe('3');
		expect(formatEpisodeRange(1, 3)).toBe('1-3');
		expect(formatEpisodeRange(0, null)).toBe('');
	});
});

describe('detectedEpisodeEnd', () => {
	it('gives the end of an unbroken run only', () => {
		expect(detectedEpisodeEnd([1, 2, 3])).toBe(3);
		expect(detectedEpisodeEnd([1, 3])).toBeNull();
		expect(detectedEpisodeEnd([2])).toBeNull();
		expect(detectedEpisodeEnd(undefined)).toBeNull();
	});
});
