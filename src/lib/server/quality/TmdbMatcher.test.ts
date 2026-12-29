import { describe, expect, it, vi } from 'vitest';

const searchMovies = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/tmdb.js', () => ({ tmdb: { searchMovies, searchTv: vi.fn() } }));

const { TmdbMatcher } = await import('./TmdbMatcher.js');

describe('titleSimilarity', () => {
	const matcher = new TmdbMatcher();

	it.each([
		["Don't Look: Up", 'dont look up', 1],
		['Spider-Man', 'Spiderman', 1],
		['Тихий Берег', 'Тихий берег!', 1],
		['静かな海', '静かな海', 1]
	])('%s is %s', (a, b, expected) => {
		expect(matcher.titleSimilarity(a, b)).toBe(expected);
	});

	it.each([
		['Тихий Берег', 'Дальний Свет'],
		['静かな海', '遠い光'],
		['조용한 바다', '먼 빛'],
		['Тихий Берег', 'Far Light']
	])('%s is not %s', (a, b) => {
		expect(matcher.titleSimilarity(a, b)).toBeLessThan(0.5);
	});
});
