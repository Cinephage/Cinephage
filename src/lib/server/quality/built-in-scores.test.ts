import { describe, expect, it } from 'vitest';
import { acceptedAfterSave, builtInScoresToStore, newDefaultScores } from './built-in-scores.js';

const defaults = { a: 100, b: 50 };

describe('builtInScoresToStore', () => {
	it('stores 0 for a default score that was removed', () => {
		expect(builtInScoresToStore(defaults, { a: 100, b: 50 }, { b: 60 })).toEqual({ a: 0, b: 60 });
	});

	it('drops the score of a format without a default', () => {
		expect(builtInScoresToStore(defaults, { a: 100, b: 50, own: 5 }, defaults)).toEqual(defaults);
	});

	it('goes back to the defaults when no scores are sent', () => {
		expect(builtInScoresToStore(defaults, { a: 0, b: 7 }, {})).toEqual(defaults);
	});
});

describe('newDefaultScores', () => {
	it('offers only defaults with a score that are not stored, not even as 0', () => {
		expect(newDefaultScores({ a: 100, b: 50, c: -20, d: 0 }, { a: 100, b: 0 })).toEqual({ c: -20 });
	});
});

describe('acceptedAfterSave', () => {
	it('forgets a score the admin changed by hand', () => {
		const before = { a: 1, b: 2, c: 3 };
		expect(acceptedAfterSave(['a', 'b', 'c'], before, before, { a: 1, b: 9 }, false)).toEqual([
			'a'
		]);
	});

	it('counts the scores still on offer as accepted after a reset', () => {
		const all = { a: 1, b: 2 };
		expect(acceptedAfterSave(null, all, { a: 5 }, all, true)).toEqual(['b']);
		expect(acceptedAfterSave(null, all, {}, all, true)).toEqual([]);
	});
});
