import { describe, expect, it } from 'vitest';
import { builtInScoresToStore } from './built-in-scores.js';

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
