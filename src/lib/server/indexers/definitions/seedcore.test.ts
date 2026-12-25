/**
 * SeedCore definition tests.
 *
 * SeedCore exposes the stock UNIT3D JSON API (GET /api/torrents/filter), and its
 * category ids come from the tracker's own API reference table, so the things
 * worth pinning are the id-to-content-type routing and that a documented
 * response row parses through the real selector engine.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FilterEngine } from '../engine/FilterEngine.js';
import { SelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { CategoryMapper, RequestBuilder } from '../runtime/RequestBuilder.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { declaredSeedLimits } from '../seedDefaults.js';
import { Category } from '../types/category.js';

const definitionPath = resolve('data/indexers/definitions/seedcore.yaml');

async function loadDefinition() {
	const loader = new YamlDefinitionLoader(dirname(definitionPath));
	const result = await loader.loadOne(definitionPath);
	expect(result).not.toBeNull();
	return result!.definition;
}

function buildParser(definition: Awaited<ReturnType<typeof loadDefinition>>) {
	const templateEngine = new TemplateEngine();
	const filterEngine = new FilterEngine();
	const selectorEngine = new SelectorEngine(templateEngine);
	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
}

const context = {
	indexerId: 'seedcore',
	indexerName: 'SeedCore (SC)',
	protocol: 'torrent' as const,
	baseUrl: 'https://seedcore.net/'
};

/** Shape of a UNIT3D /api/torrents/filter response. */
function unit3dResponse() {
	return JSON.stringify({
		data: [
			{
				id: 4242,
				attributes: {
					name: 'Some.Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GROUP',
					details_link: 'https://seedcore.net/torrents/4242',
					download_link: 'https://seedcore.net/torrent/download/4242.ABCDEF',
					info_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
					size: 2147483648,
					seeders: 42,
					leechers: 3,
					times_completed: 120,
					created_at: '2026-11-20T12:30:00.000000Z',
					category_id: 1,
					imdb_id: 123456,
					tmdb_id: 12345,
					tvdb_id: null,
					meta: { poster: 'https://via.placeholder.com/90x135' },
					freeleech: '0%',
					double_upload: false
				}
			},
			{
				id: 4243,
				attributes: {
					name: 'Some.Artist.Some.Album.2024.FLAC',
					details_link: 'https://seedcore.net/torrents/4243',
					download_link: 'https://seedcore.net/torrent/download/4243.ABCDEF',
					info_hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
					size: 536870912,
					seeders: 7,
					leechers: 1,
					times_completed: 9,
					created_at: '2026-11-21T08:00:00.000000Z',
					category_id: 3,
					imdb_id: null,
					tmdb_id: null,
					tvdb_id: null,
					meta: {},
					freeleech: '100%',
					double_upload: true
				}
			}
		]
	});
}

describe('SeedCore definition', () => {
	it('loads as a private UNIT3D torrent indexer', async () => {
		const definition = await loadDefinition();
		expect(definition.id).toBe('seedcore');
		expect(definition.type).toBe('private');
		expect(definition.protocol).toBe('torrent');
		expect(definition.links[0]).toBe('https://seedcore.net/');
		// 30 API requests/min published; 3 s between requests keeps us at 20/min.
		expect(definition.requestdelay).toBe(3);
	});

	it('routes each documented category id to its content type', async () => {
		const definition = await loadDefinition();
		const mapper = new CategoryMapper(definition);

		expect(mapper.mapToTracker([2000])).toEqual(['1']); // Movies
		expect(mapper.mapToTracker([5000])).toEqual(['2']); // TV
		expect(mapper.mapToTracker([3000])).toEqual(['3']); // Music
		expect(mapper.mapToTracker([4050])).toEqual(['4']); // Games

		expect(mapper.mapFromTracker('1')).toEqual([2000]);
		expect(mapper.mapFromTracker('3')).toEqual([3000]);
	});

	it('carries the tracker Hit and Run floor as the indexer defaults', async () => {
		const definition = await loadDefinition();
		expect(declaredSeedLimits(definition)).toEqual({
			ratio: '1.0',
			seedTimeMinutes: 4320 // 3 days
		});
	});

	it('parses a UNIT3D filter response into releases', async () => {
		const definition = await loadDefinition();
		const parser = buildParser(definition);

		const result = parser.parse(unit3dResponse(), definition.search.paths?.[0], context);

		expect(result.errors).toEqual([]);
		expect(result.releases).toHaveLength(2);

		const movie = result.releases[0];
		expect(movie.title).toBe('Some.Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GROUP');
		expect(movie.downloadUrl).toBe('https://seedcore.net/torrent/download/4242.ABCDEF');
		expect(movie.size).toBe(2147483648);
		expect(movie.torrent?.seeders).toBe(42);
		// The parser fills the flat field; consumers read torrent?.infoHash ?? infoHash.
		expect(movie.infoHash).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
		expect(movie.categories).toContain(2000);
		expect(movie.torrent?.downloadFactor).toBe(1);

		const album = result.releases[1];
		expect(album.categories).toContain(3000);
		expect(album.torrent?.downloadFactor).toBe(0);
		expect(album.torrent?.uploadFactor).toBe(2);
	});

	it('builds a category-filtered UNIT3D filter request', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults({ apikey: 'test-key' }, definition.settings ?? []);
		const builder = new RequestBuilder(definition, templateEngine, new FilterEngine());

		const [request] = builder.buildSearchRequests({
			searchType: 'movie',
			query: 'Some.Movie',
			year: 2024,
			categories: [Category.MOVIES]
		});

		expect(request).toBeDefined();
		expect(request.method).toBe('GET');
		const url = new URL(request.url);
		expect(url.origin + url.pathname).toBe('https://seedcore.net/api/torrents/filter');
		// Movie routing must reach SeedCore's own category id, and the per-search
		// filters the tracker documents must be present.
		expect(url.searchParams.getAll('categories[]')).toEqual(['1']);
		expect(url.searchParams.get('name')).toBe('Some.Movie 2024');
		expect(url.searchParams.get('sortField')).toBe('created_at');
		expect(url.searchParams.get('sortDirection')).toBe('desc');
		expect(url.searchParams.get('perPage')).toBe('100');
		// Empty typed params are dropped, not sent as blanks.
		expect(url.searchParams.has('seasonNumber')).toBe(false);
		expect(url.searchParams.get('free[]')).toBeNull();
		expect(request.headers.Authorization).toContain('Bearer test-key');
	});

	it('sends an id-only movie search without a name parameter', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults({ apikey: 'test-key' }, definition.settings ?? []);
		const builder = new RequestBuilder(definition, templateEngine, new FilterEngine());

		const [request] = builder.buildSearchRequests({
			searchType: 'movie',
			imdbId: 'tt0133093',
			limit: 10
		});

		const url = new URL(request.url);
		expect(url.searchParams.get('imdbId')).toBe('0133093');
		expect(url.searchParams.has('name')).toBe(false);
	});
});
