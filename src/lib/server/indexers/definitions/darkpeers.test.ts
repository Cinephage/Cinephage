/**
 * DarkPeers definition tests.
 *
 * DarkPeers exposes the UNIT3D JSON API. These tests use the real loader,
 * request builder, and response parser with a fictional API response.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFilterEngine } from '../engine/FilterEngine.js';
import { createSelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { CategoryMapper, RequestBuilder } from '../runtime/RequestBuilder.js';
import { declaredSeedLimits } from '../seedDefaults.js';
import { Category } from '../types/category.js';

const definitionPath = resolve('data/indexers/definitions/darkpeers.yaml');

async function loadDefinition() {
	const loader = new YamlDefinitionLoader(dirname(definitionPath));
	const result = await loader.loadOne(definitionPath);
	expect(result).not.toBeNull();
	return result!.definition;
}

function buildParser(
	definition: Awaited<ReturnType<typeof loadDefinition>>,
	settings: Record<string, unknown> = {}
) {
	const templateEngine = new TemplateEngine();
	templateEngine.setConfigWithDefaults(settings, definition.settings ?? []);
	const filterEngine = createFilterEngine(templateEngine);
	const selectorEngine = createSelectorEngine(templateEngine, filterEngine);
	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
}

const context = {
	indexerId: 'darkpeers',
	indexerName: 'DarkPeers',
	protocol: 'torrent' as const,
	baseUrl: 'https://darkpeers.org/'
};

function unit3dResponse() {
	return JSON.stringify({
		data: [
			{
				id: 4242,
				attributes: {
					name: 'Some.Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GROUP',
					files: [{ name: 'Some.Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GROUP.mkv' }],
					num_file: 1,
					details_link: 'https://darkpeers.org/torrents/4242',
					download_link: 'https://darkpeers.org/torrent/download/4242.ABCDEF',
					info_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
					size: 2147483648,
					seeders: 42,
					leechers: 3,
					times_completed: 120,
					created_at: '2026-11-20T12:30:00.000000Z',
					category_id: 1,
					imdb_id: 133093,
					tmdb_id: 603,
					tvdb_id: null,
					featured: false,
					freeleech: '0%',
					double_upload: false
				}
			},
			{
				id: 4243,
				attributes: {
					name: 'Some.Anime.S01.1080p.WEB-DL-GROUP',
					files: [{ name: 'episode-01.mkv' }, { name: 'episode-02.mkv' }],
					num_file: 2,
					details_link: 'https://darkpeers.org/torrents/4243',
					download_link: 'https://darkpeers.org/torrent/download/4243.ABCDEF',
					info_hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
					size: 536870912,
					seeders: 7,
					leechers: 1,
					times_completed: 9,
					created_at: '2026-11-21T08:00:00.000000Z',
					category_id: 9,
					imdb_id: null,
					tmdb_id: null,
					tvdb_id: 12345,
					featured: true,
					freeleech: '0%',
					double_upload: false
				}
			}
		]
	});
}

describe('DarkPeers definition', () => {
	it('loads as a private UNIT3D torrent indexer', async () => {
		const definition = await loadDefinition();
		expect(definition.id).toBe('darkpeers');
		expect(definition.type).toBe('private');
		expect(definition.protocol).toBe('torrent');
		expect(definition.links[0]).toBe('https://darkpeers.org/');
		expect(definition.settings?.find((setting) => setting.name === 'apikey')?.type).toBe(
			'password'
		);
	});

	it('maps the tracker categories and declares its seeding floor', async () => {
		const definition = await loadDefinition();
		const mapper = new CategoryMapper(definition);

		expect(mapper.mapToTracker([Category.MOVIES])).toEqual(['1']);
		expect(mapper.mapToTracker([Category.TV])).toEqual(['2', '9']);
		expect(mapper.mapToTracker([Category.TV_ANIME])).toEqual(['9']);
		expect(mapper.mapToTracker([Category.AUDIO])).toEqual(['3']);
		expect(mapper.mapToTracker([Category.BOOKS])).toEqual(['8']);
		expect(mapper.mapFromTracker('9')).toEqual(
			expect.arrayContaining([Category.TV_ANIME, Category.TV])
		);
		expect(declaredSeedLimits(definition)).toEqual({ ratio: '1.0', seedTimeMinutes: 8640 });
	});

	it('builds an authenticated category-filtered UNIT3D request', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults(
			{ apikey: 'test-key', freeleech: true },
			definition.settings ?? []
		);
		const builder = new RequestBuilder(
			definition,
			templateEngine,
			createFilterEngine(templateEngine)
		);

		const [request] = builder.buildSearchRequests({
			searchType: 'movie',
			query: 'Some.Movie',
			year: 2024,
			categories: [Category.MOVIES]
		});

		expect(request).toBeDefined();
		expect(request.method).toBe('GET');
		const url = new URL(request.url);
		expect(url.origin + url.pathname).toBe('https://darkpeers.org/api/torrents/filter');
		expect(url.searchParams.getAll('categories[]')).toEqual(['1']);
		expect(url.searchParams.get('name')).toBe('Some Movie 2024');
		expect(url.searchParams.get('free[]')).toBe('100');
		expect(url.searchParams.get('sortField')).toBe('created_at');
		expect(url.searchParams.get('sortDirection')).toBe('desc');
		expect(url.searchParams.get('perPage')).toBe('100');
		expect(request.headers.Authorization).toBe('Bearer test-key');
	});

	it('sends an id-only movie search without an empty name parameter', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults({ apikey: 'test-key' }, definition.settings ?? []);
		const builder = new RequestBuilder(
			definition,
			templateEngine,
			createFilterEngine(templateEngine)
		);

		const [request] = builder.buildSearchRequests({
			searchType: 'movie',
			imdbId: 'tt0133093',
			limit: 10
		});

		const url = new URL(request.url);
		expect(url.searchParams.get('imdbId')).toBe('0133093');
		expect(url.searchParams.has('name')).toBe(false);
	});

	it('parses UNIT3D rows, filename titles, categories, and volume factors', async () => {
		const definition = await loadDefinition();
		const result = buildParser(definition).parse(
			unit3dResponse(),
			definition.search.paths?.[0],
			context
		);

		expect(result.errors).toEqual([]);
		expect(result.releases).toHaveLength(2);

		const movie = result.releases[0];
		expect(movie.title).toBe('Some.Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GROUP.mkv');
		expect(movie.downloadUrl).toBe('https://darkpeers.org/torrent/download/4242.ABCDEF');
		expect(movie.infoHash).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
		expect(movie.categories).toContain(Category.MOVIES);
		expect(movie.torrent?.downloadFactor).toBe(1);
		expect(movie.torrent?.uploadFactor).toBe(1);
		expect(movie.torrent?.minimumRatio).toBe(1);
		expect(movie.torrent?.minimumSeedTime).toBe(8640);

		const anime = result.releases[1];
		expect(anime.title).toBe('Some.Anime.S01.1080p.WEB-DL-GROUP');
		expect(anime.categories).toEqual(expect.arrayContaining([Category.TV_ANIME, Category.TV]));
		expect(anime.torrent?.downloadFactor).toBe(0);
		expect(anime.torrent?.uploadFactor).toBe(2);
	});

	it('can keep the release name instead of a single-file filename', async () => {
		const definition = await loadDefinition();
		const result = buildParser(definition, { single_file_release_use_filename: false }).parse(
			unit3dResponse(),
			definition.search.paths?.[0],
			context
		);

		expect(result.releases[0].title).toBe('Some.Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GROUP');
	});

	it('keeps only freeleech rows when asked, because the API returns them all', async () => {
		const definition = await loadDefinition();
		const result = buildParser(definition, { freeleech: true }).parse(
			unit3dResponse(),
			definition.search.paths?.[0],
			context
		);

		expect(result.releases.map((release) => release.title)).toEqual([
			'Some.Anime.S01.1080p.WEB-DL-GROUP'
		]);
	});

	it('stays under the 30 requests per minute of the API', async () => {
		const definition = await loadDefinition();
		expect(60 / definition.requestdelay!).toBeLessThan(30);
	});
});
