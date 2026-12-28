import { beforeEach, describe, expect, it, vi } from 'vitest';

const tmdb = vi.hoisted(() => ({
	getMovieAlternateTitles: vi.fn(),
	getMovieTranslations: vi.fn(),
	getTvAlternateTitles: vi.fn(),
	getTvTranslations: vi.fn()
}));
vi.mock('#lib/server/tmdb.js', () => ({ tmdb }));

const { findKnownTitles } = await import('./known-titles.js');

const result = (id: number, title: string, original_title = title) => ({
	id,
	title,
	original_title,
	poster_path: null,
	overview: '',
	vote_average: 0
});

beforeEach(() => {
	vi.resetAllMocks();
	tmdb.getMovieAlternateTitles.mockResolvedValue({ titles: [] });
	tmdb.getMovieTranslations.mockResolvedValue({ translations: [] });
	tmdb.getTvAlternateTitles.mockResolvedValue({ results: [] });
	tmdb.getTvTranslations.mockResolvedValue({ translations: [] });
});

describe('findKnownTitles', () => {
	it('finds the film by an alternative title or a translation', async () => {
		tmdb.getMovieAlternateTitles.mockImplementation(async (id: number) => ({
			titles: id === 2 ? [{ title: 'Тихий берег!' }] : [{ title: 'Дальний Свет' }]
		}));
		tmdb.getMovieTranslations.mockImplementation(async (id: number) => ({
			translations: id === 3 ? [{ data: { title: 'Тихий Берег' } }] : [{ data: {} }]
		}));
		const results = [result(1, 'Far Light'), result(2, 'Quiet Shore'), result(3, 'Calm Coast')];

		expect(
			[...(await findKnownTitles('Тихий Берег', undefined, results, 'movie')).keys()].sort()
		).toEqual([2, 3]);
	});

	it('finds a series by the name of its translation', async () => {
		tmdb.getTvTranslations.mockResolvedValue({ translations: [{ data: { name: '静かな海' } }] });
		expect(
			(await findKnownTitles('静かな海', undefined, [result(1, 'Calm Sea')], 'tv')).get(1)
		).toBe('静かな海');
	});

	it('finds a Japanese series by its Chinese name', async () => {
		tmdb.getTvAlternateTitles.mockResolvedValue({ results: [{ title: '宁静的海' }] });
		const results = [result(1, 'Calm Sea', '静かな海')];
		expect((await findKnownTitles('宁静的海', undefined, results, 'tv')).get(1)).toBe('宁静的海');
	});

	it('looks further when the work of that name is of another year', async () => {
		tmdb.getMovieAlternateTitles.mockImplementation(async (id: number) => ({
			titles: id === 2 ? [{ title: 'Тихий Берег' }] : []
		}));
		const results = [
			{ ...result(1, 'Тихий Берег'), release_date: '1970-01-01' },
			{ ...result(2, 'Quiet Shore'), release_date: '2002-03-01' }
		];
		expect([...(await findKnownTitles('Тихий Берег', 2002, results, 'movie')).keys()]).toEqual([2]);
		expect((await findKnownTitles('Тихий Берег', 1970, results, 'movie')).size).toBe(0);
	});

	it('does not take a sequel for the film', async () => {
		tmdb.getMovieAlternateTitles.mockResolvedValue({ titles: [{ title: '静かな海4' }] });
		expect(
			(await findKnownTitles('静かな海3', undefined, [result(1, 'Calm Sea 4')], 'movie')).size
		).toBe(0);
	});

	it.each([
		['a title in Latin letters', 'Quiet Shore', [result(1, 'Far Light', 'Дальний Свет')]],
		['a title the result already has', 'Тихий Берег', [result(1, 'Quiet Shore', 'Тихий Берег')]]
	])('asks TMDB nothing for %s', async (_name, title, results) => {
		expect((await findKnownTitles(title, undefined, results, 'movie')).size).toBe(0);
		expect(tmdb.getMovieAlternateTitles).not.toHaveBeenCalled();
		expect(tmdb.getMovieTranslations).not.toHaveBeenCalled();
	});

	it('keeps the titles of one request when the other fails', async () => {
		tmdb.getMovieAlternateTitles.mockRejectedValue(new Error('offline'));
		tmdb.getMovieTranslations.mockResolvedValue({
			translations: [{ data: { title: 'Тихий Берег' } }]
		});
		expect(
			(await findKnownTitles('Тихий Берег', undefined, [result(1, 'Quiet Shore')], 'movie')).size
		).toBe(1);
	});
});
