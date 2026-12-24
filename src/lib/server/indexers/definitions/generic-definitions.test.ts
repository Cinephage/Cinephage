/**
 * Requests of the generic definitions: newznab, torznab, jackett, prowlarr and
 * the usenet-crawler preset.
 *
 * These definitions serve servers whose content is not known in advance, so one
 * `caps` block decides what every search type sends. The URLs are compared
 * whole, as the indexer sends them: a change meant for one search type that
 * reaches another one shows up here.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { evaluateIndexerSearchAvailability } from '../search/availability.js';
import { getCategoriesForSearchType, type IndexerConfig, type SearchCriteria } from '../types';

const getMock = vi.hoisted(() => vi.fn());

vi.mock('../http/IndexerHttp', async (importOriginal) => ({
	...(await importOriginal<typeof import('../http/IndexerHttp')>()),
	createIndexerHttp: () => ({ get: getMock, setCookies: vi.fn(), parseAndStoreCookies: vi.fn() })
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({ initialize: vi.fn() })
}));

const { UnifiedIndexer } = await import('../runtime/UnifiedIndexer.js');

const BASE_URL = 'http://indexer.test/';

const EMPTY_FEED = '<rss version="2.0"><channel></channel></rss>';
const EMPTY_RESPONSES = {
	newznab: EMPTY_FEED,
	torznab: EMPTY_FEED,
	jackett: '{"Results":[]}',
	prowlarr: '[]',
	'usenet-crawler': EMPTY_FEED
};
type DefinitionId = keyof typeof EMPTY_RESPONSES;

const MOVIE_IDS = [2000, 2010, 2020, 2030, 2040, 2045, 2050, 2060, 2070];
const TV_IDS = [5000, 5010, 5020, 5030, 5040, 5045, 5050, 5060, 5070, 5080];
const AUDIO_IDS = [3000, 3010, 3020, 3030, 3040, 3050, 3060];

const cat = (ids: number[]) => `cat=${ids.join('%2C')}`;
const jackettCategories = (ids: number[]) => ids.map((id) => `Category%5B%5D=${id}`).join('&');

const movie: SearchCriteria = { searchType: 'movie', query: 'Some Movie', year: 2020 };
const episode: SearchCriteria = { searchType: 'tv', query: 'Some Show', season: 1, episode: 5 };
const text: SearchCriteria = { searchType: 'basic', query: 'Some Text' };
/** As MusicSearchService builds it for an album. */
const album: SearchCriteria = {
	searchType: 'music',
	query: 'Some Artist Some Album',
	artist: 'Some Artist',
	album: 'Some Album',
	year: 2021,
	categories: getCategoriesForSearchType('music')
};
const book: SearchCriteria = { searchType: 'book', query: 'Some Author Some Book' };

async function createIndexer(definitionId: DefinitionId, additionalCategories?: number[]) {
	const path = resolve(`data/indexers/definitions/${definitionId}.yaml`);
	const loaded = await new YamlDefinitionLoader(dirname(path)).loadOne(path);
	expect(loaded).not.toBeNull();

	const record: IndexerRecord = {
		id: crypto.randomUUID(),
		name: definitionId,
		definitionId,
		baseUrl: BASE_URL,
		isBuiltIn: false,
		enabled: true,
		upstreamEnabled: null,
		orphaned: false,
		alternateUrls: null,
		priority: 25,
		enableAutomaticSearch: true,
		enableInteractiveSearch: true,
		settings: null,
		protocolSettings: null,
		cachedCategories: null,
		additionalCategories: additionalCategories ?? null,
		rateLimitPerMinute: null,
		createdAt: null,
		updatedAt: null
	};
	return new UnifiedIndexer({
		record,
		definition: loaded!.definition,
		settings: { apikey: 'key', trackerId: 'demo', indexerId: '5' },
		additionalCategories
	});
}

/** Run a search and return the URLs it requested, in order and without the host. */
async function sentUrls(
	definitionId: DefinitionId,
	criteria: SearchCriteria,
	additionalCategories?: number[]
): Promise<string[]> {
	const indexer = await createIndexer(definitionId, additionalCategories);
	getMock.mockReset().mockImplementation(async (url: string) => ({
		url,
		status: 200,
		headers: new Headers(),
		body: EMPTY_RESPONSES[definitionId]
	}));
	await indexer.search(criteria);
	return getMock.mock.calls.map(([url]) => url.replace(BASE_URL, '/'));
}

describe('generic definitions: movie, TV and text requests', () => {
	it.each<{ id: DefinitionId; movie: string[]; episode: string[]; text: string[] }>([
		{
			id: 'newznab',
			movie: [`/api?t=movie&${cat(MOVIE_IDS)}&q=Some%20Movie%202020&apikey=key&limit=100`],
			episode: [
				`/api?t=tvsearch&${cat(TV_IDS)}&season=1&ep=5&q=Some%20Show%20S01E05&apikey=key&limit=100`
			],
			text: ['/api?t=search&q=Some%20Text&apikey=key&limit=100']
		},
		{
			id: 'torznab',
			movie: [
				`/api?t=movie&q=Some%20Movie%202020&${cat(MOVIE_IDS)}&apikey=key&limit=100`,
				`/api?t=search&q=Some%20Movie%202020&${cat(MOVIE_IDS)}&apikey=key&limit=100`
			],
			episode: [
				`/api?t=tvsearch&season=1&ep=5&q=Some%20Show%20S01E05&${cat(TV_IDS)}&apikey=key&limit=100`,
				`/api?t=search&q=Some%20Show%20S01E05&${cat(TV_IDS)}&apikey=key&limit=100`
			],
			text: ['/api?t=search&q=Some%20Text&apikey=key&limit=100']
		},
		{
			id: 'jackett',
			movie: [
				`/api/v2.0/indexers/all/results?Query=Some%20Movie%202020&apikey=key&Tracker%5B%5D=demo&${jackettCategories(MOVIE_IDS)}`
			],
			episode: [
				`/api/v2.0/indexers/all/results?Query=Some%20Show%20S01E05&apikey=key&Tracker%5B%5D=demo&${jackettCategories(TV_IDS)}`
			],
			text: ['/api/v2.0/indexers/all/results?Query=Some%20Text&apikey=key&Tracker%5B%5D=demo']
		},
		{
			// Prowlarr reads categories= as a choice of trackers, so an indexer
			// without a category restriction sends none.
			id: 'prowlarr',
			movie: ['/api/v1/search?query=Some%20Movie%202020&type=movie&apikey=key&indexerIds=5'],
			episode: ['/api/v1/search?query=Some%20Show%20S01E05&type=search&apikey=key&indexerIds=5'],
			text: ['/api/v1/search?query=Some%20Text&type=search&apikey=key&indexerIds=5']
		},
		{
			// The preset declares fewer movie and TV categories than the others.
			id: 'usenet-crawler',
			movie: [0, 100].map(
				(offset) =>
					`/api?t=search&apikey=key&q=Some%20Movie%202020&cat=2000,2010,2020,2030,2040,2045,2050,2060&extended=1&o=xml&limit=100&offset=${offset}`
			),
			episode: [0, 100].map(
				(offset) =>
					`/api?t=search&apikey=key&q=Some%20Show%20S01E05&cat=5000,5020,5030,5040,5045,5060,5070,5080&extended=1&o=xml&limit=100&offset=${offset}&season=1&ep=5`
			),
			text: [0, 100].map(
				(offset) =>
					`/api?t=search&apikey=key&q=Some%20Text&extended=1&o=xml&limit=100&offset=${offset}`
			)
		}
	])('$id', async ({ id, ...expected }) => {
		expect(await sentUrls(id, movie)).toEqual(expected.movie);
		expect(await sentUrls(id, episode)).toEqual(expected.episode);
		expect(await sentUrls(id, text)).toEqual(expected.text);
	});

	it.each<{ id: DefinitionId; imdbPrefix: string }>([
		{ id: 'newznab', imdbPrefix: '' },
		{ id: 'torznab', imdbPrefix: 'tt' }
	])('$id sends the IDs of a movie and an episode', async ({ id, imdbPrefix }) => {
		const [movieUrl] = await sentUrls(id, { ...movie, imdbId: 'tt1234567', tmdbId: 4321 });
		const movieParams = new URL(movieUrl, BASE_URL).searchParams;
		expect(movieParams.get('t')).toBe('movie');
		expect(movieParams.get('cat')).toBe(MOVIE_IDS.join(','));
		expect(movieParams.get('imdbid')).toBe(`${imdbPrefix}1234567`);
		expect(movieParams.get('tmdbid')).toBe('4321');

		const [episodeUrl] = await sentUrls(id, { ...episode, imdbId: 'tt7654321', tvdbId: 8765 });
		const episodeParams = new URL(episodeUrl, BASE_URL).searchParams;
		expect(episodeParams.get('t')).toBe('tvsearch');
		expect(episodeParams.get('cat')).toBe(TV_IDS.join(','));
		expect(episodeParams.get('imdbid')).toBe(`${imdbPrefix}7654321`);
		expect(episodeParams.get('tvdbid')).toBe('8765');
		expect(episodeParams.get('season')).toBe('1');
		expect(episodeParams.get('ep')).toBe('5');
	});
});

describe('generic definitions: music', () => {
	const ids = Object.keys(EMPTY_RESPONSES) as DefinitionId[];

	it.each(ids)('%s takes a music search beside movies and TV, but no books', async (id) => {
		const indexer = await createIndexer(id);

		expect(indexer.canSearch(album)).toBe(true);
		expect(indexer.canSearch(movie)).toBe(true);
		expect(indexer.canSearch(episode)).toBe(true);
		expect(indexer.canSearch(book)).toBe(false);
	});

	it.each(ids)('%s alone is enough for the music search of the search API', async (id) => {
		const { capabilities } = await createIndexer(id);
		const config = { id, definitionId: id, enabled: true } as IndexerConfig;

		const availability = evaluateIndexerSearchAvailability([config], {
			searchType: 'music',
			searchSource: 'interactive',
			getDefinitionCapabilities: () => capabilities
		});

		expect(availability).toEqual({ ok: true, code: 'OK' });
	});

	// Artist and album go out as the text search of the definition. A dedicated
	// audio search is not requested: not every server offers one.
	it.each<{ id: DefinitionId; urls: string[] }>([
		{
			id: 'newznab',
			urls: [`/api?t=search&${cat(AUDIO_IDS)}&q=Some%20Artist%20Some%20Album&apikey=key&limit=100`]
		},
		{
			id: 'torznab',
			urls: [`/api?t=search&q=Some%20Artist%20Some%20Album&${cat(AUDIO_IDS)}&apikey=key&limit=100`]
		},
		{
			id: 'jackett',
			urls: [
				`/api/v2.0/indexers/all/results?Query=Some%20Artist%20Some%20Album&apikey=key&Tracker%5B%5D=demo&${jackettCategories(AUDIO_IDS)}`
			]
		},
		{
			// No categories without a restriction, as for movies and TV.
			id: 'prowlarr',
			urls: [
				'/api/v1/search?query=Some%20Artist%20Some%20Album&type=search&apikey=key&indexerIds=5'
			]
		},
		{
			// This server does not list 3060.
			id: 'usenet-crawler',
			urls: [0, 100].map(
				(offset) =>
					`/api?t=search&apikey=key&q=Some%20Artist%20Some%20Album&cat=3000,3010,3020,3030,3040,3050&extended=1&o=xml&limit=100&offset=${offset}`
			)
		}
	])('$id sends artist and album as a text search', async ({ id, urls }) => {
		expect(await sentUrls(id, album)).toEqual(urls);
	});

	it('requests only the audio categories an indexer is restricted to', async () => {
		const mp3AndLossless = [3010, 3040];

		expect((await createIndexer('newznab', mp3AndLossless)).canSearch(album)).toBe(true);
		expect(await sentUrls('newznab', album, mp3AndLossless)).toEqual([
			`/api?t=search&${cat(mp3AndLossless)}&q=Some%20Artist%20Some%20Album&apikey=key&limit=100`
		]);
		expect(await sentUrls('prowlarr', album, mp3AndLossless)).toEqual([
			'/api/v1/search?query=Some%20Artist%20Some%20Album&type=search&apikey=key&indexerIds=5&categories=3010&categories=3040'
		]);
	});

	it('sends a mixed selection of categories as a whole with every search type', async () => {
		// A selection is not narrowed to the type that is searched for.
		const selection = [2000, 2040, 3000, 3010, 5000, 5040];

		expect(await sentUrls('newznab', album, selection)).toEqual([
			`/api?t=search&${cat(selection)}&q=Some%20Artist%20Some%20Album&apikey=key&limit=100`
		]);
		expect(await sentUrls('newznab', movie, selection)).toEqual([
			`/api?t=movie&${cat(selection)}&q=Some%20Movie%202020&apikey=key&limit=100`
		]);
		expect(await sentUrls('newznab', episode, selection)).toEqual([
			`/api?t=tvsearch&${cat(selection)}&season=1&ep=5&q=Some%20Show%20S01E05&apikey=key&limit=100`
		]);
	});

	it.each<DefinitionId>(['newznab', 'torznab'])(
		'%s sends no category when the stored selection is empty',
		async (id) => {
			// The settings dialog stores [] when an indexer is edited without a selection.
			expect(await sentUrls(id, album, [])).toEqual([
				'/api?t=search&q=Some%20Artist%20Some%20Album&apikey=key&limit=100'
			]);
		}
	);

	it('leaves out an indexer that is restricted to movies and TV', async () => {
		const indexer = await createIndexer('newznab', [2000, 5000]);

		expect(indexer.canSearch(album)).toBe(false);
	});
});
