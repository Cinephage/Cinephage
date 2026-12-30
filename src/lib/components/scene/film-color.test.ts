import { describe, expect, it } from 'vitest';
import { pickFilmColor } from './film-color.js';

const pixels = (...groups: [count: number, r: number, g: number, b: number][]) =>
	groups.flatMap(([count, r, g, b]) => Array.from({ length: count }, () => [r, g, b, 255]).flat());

describe('pickFilmColor', () => {
	it('gives the hue most of the coloured pixels share', () => {
		// An orange poster with black bars and a small blue logo.
		const color = pickFilmColor(pixels([60, 230, 120, 20], [35, 5, 5, 5], [5, 20, 60, 220]));
		expect(color?.hue).toBeGreaterThan(40);
		expect(color?.hue).toBeLessThan(65);
		expect(color?.strength).toBeGreaterThan(0.6);
	});

	it('finds a red that sits on both sides of the 0 degree mark', () => {
		const color = pickFilmColor(pixels([30, 200, 20, 60], [30, 200, 20, 90], [20, 30, 90, 40]));
		expect(color).not.toBeNull();
		expect(color!.hue > 340 || color!.hue < 30).toBe(true);
	});

	it('tints a pale poster less than a vivid one', () => {
		const pale = pickFilmColor(pixels([20, 120, 150, 190], [80, 200, 200, 200]));
		const vivid = pickFilmColor(pixels([100, 20, 90, 230]));
		expect(pale!.strength).toBeLessThan(vivid!.strength / 3);
	});

	it('leaves the theme alone for a black and white poster, or for nothing', () => {
		expect(pickFilmColor(pixels([50, 10, 10, 10], [50, 230, 230, 230]))).toBeNull();
		expect(pickFilmColor([])).toBeNull();
	});
});
