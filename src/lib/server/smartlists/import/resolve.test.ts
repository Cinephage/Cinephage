import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parseListImportCsv } from './csv.js';
import { resolveCsvImport, type CsvImportResolver } from './resolve.js';
import { CsvImportProvider } from '../providers/CsvImportProvider.js';
import type { IdResolutionResult } from '../ExternalIdResolver.js';

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8');

const NOW = new Date('2026-01-02T03:04:05.000Z');

/** Resolves by IMDb id or by "title|year", like TMDB find and search would. */
function fakeResolver(known: Record<string, { tmdbId: number; title?: string }>) {
	const resolveItemsBatch = vi.fn<CsvImportResolver['resolveItemsBatch']>(async (items) =>
		items.map((item): IdResolutionResult => {
			const hit = (item.imdbId && known[item.imdbId]) || known[`${item.title}|${item.year}`];
			return hit
				? {
						success: true,
						tmdbId: hit.tmdbId,
						title: hit.title ?? item.title,
						posterPath: '/p.jpg'
					}
				: { success: false, tmdbId: null, error: 'No TMDB results found' };
		})
	);
	return { resolveItemsBatch };
}

describe('resolveCsvImport', () => {
	it('matches Letterboxd rows by title and year and reports the rest as unmatched', async () => {
		const resolver = fakeResolver({
			'The Matrix|1999': { tmdbId: 603 },
			'Parasite|2019': { tmdbId: 496243 }
		});

		const result = await resolveCsvImport(
			parseListImportCsv(fixture('letterboxd-watchlist.csv')),
			'movie',
			resolver,
			{ fileName: 'watchlist.csv', now: NOW }
		);

		expect(resolver.resolveItemsBatch).toHaveBeenCalledWith(
			[
				{ imdbId: undefined, title: 'The Matrix', year: 1999 },
				{ imdbId: undefined, title: 'Crouching Tiger, Hidden Dragon', year: 2000 },
				{ imdbId: undefined, title: 'Parasite', year: 2019 }
			],
			'movie',
			10
		);
		expect(result).toMatchObject({
			format: 'letterboxd',
			fileName: 'watchlist.csv',
			importedAt: NOW.toISOString(),
			totalRows: 3,
			matchedCount: 2,
			unmatchedCount: 1,
			skippedCount: 0,
			duplicateCount: 0,
			truncated: false
		});
		expect(result.items.map((item) => item.tmdbId)).toEqual([603, 496243]);
		expect(result.unmatched).toEqual([
			{ title: 'Crouching Tiger, Hidden Dragon', year: 2000, imdbId: undefined }
		]);
	});

	it('resolves IMDb rows by id and keeps only the list media type', async () => {
		const resolver = fakeResolver({
			tt0903747: { tmdbId: 1396, title: 'Breaking Bad' },
			tt7366338: { tmdbId: 87108, title: 'Chernobyl' }
		});

		const result = await resolveCsvImport(
			parseListImportCsv(fixture('imdb-list.csv')),
			'tv',
			resolver,
			{ now: NOW }
		);

		// Only the two series are looked up; two movies plus two invalid rows are skipped.
		expect(resolver.resolveItemsBatch.mock.calls[0][0]).toEqual([
			{ imdbId: 'tt0903747', title: 'Breaking Bad', year: 2008 },
			{ imdbId: 'tt7366338', title: 'Chernobyl', year: 2019 }
		]);
		expect(result.skippedCount).toBe(4);
		expect(result.matchedCount).toBe(2);
		expect(result.items).toEqual([
			{
				tmdbId: 1396,
				title: 'Breaking Bad',
				year: 2008,
				imdbId: 'tt0903747',
				posterPath: '/p.jpg'
			},
			{ tmdbId: 87108, title: 'Chernobyl', year: 2019, imdbId: 'tt7366338', posterPath: '/p.jpg' }
		]);
	});

	it('drops rows that resolve to a title already imported', async () => {
		const parsed = parseListImportCsv('Name,Year\nHeat,1995\nHeat,1995\nHeat (1995),1995');
		const resolver = fakeResolver({
			'Heat|1995': { tmdbId: 949 },
			'Heat (1995)|1995': { tmdbId: 949 }
		});

		const result = await resolveCsvImport(parsed, 'movie', resolver);
		expect(result.matchedCount).toBe(1);
		expect(result.duplicateCount).toBe(2);
		expect(result.items).toHaveLength(1);
	});

	it('produces a snapshot the CSV import provider accepts and serves', async () => {
		const resolver = fakeResolver({ 'Heat|1995': { tmdbId: 949 } });
		const result = await resolveCsvImport(
			parseListImportCsv(fixture('letterboxd-list.csv')),
			'movie',
			resolver
		);

		const provider = new CsvImportProvider();
		const config = { csvImport: result };
		expect(provider.validateConfig(config)).toBe(true);
		expect(provider.validateConfig({ csvImport: { ...result, items: [] } })).toBe(false);
		expect(provider.validateConfig({})).toBe(false);

		const fetched = await provider.fetchItems(config, 'movie');
		expect(fetched).toEqual({
			items: [{ tmdbId: 949, imdbId: undefined, title: 'Heat', year: 1995, posterPath: '/p.jpg' }],
			totalCount: 1,
			failedCount: 0
		});
	});
});
