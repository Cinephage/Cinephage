/**
 * ID searches on a native Newznab indexer, from the server's capabilities answer
 * to the requests and the releases that are kept.
 */

import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader';
import { YamlIndexerFactory } from '../loader/YamlIndexerFactory';
import { getNewznabCapabilitiesProvider } from '../newznab/NewznabCapabilitiesProvider';
import type { IIndexer, IndexerConfig, ReleaseResult, SearchCriteria } from '../types';
import { SearchOrchestrator } from './SearchOrchestrator';

const { httpGet } = vi.hoisted(() => ({ httpGet: vi.fn() }));

vi.mock('../http/IndexerHttp', async (importOriginal) => ({
	...(await importOriginal<typeof import('../http/IndexerHttp')>()),
	createIndexerHttp: () => ({
		get: httpGet,
		setCookies: vi.fn(),
		parseAndStoreCookies: vi.fn()
	})
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({ initialize: vi.fn() })
}));

const MOVIE_MODE = '<movie-search available="yes" supportedParams="q,imdbid"/>';
const TV_MODE = '<tv-search available="yes" supportedParams="q,tvdbid,season,ep"/>';

function capsXml(modes: string): string {
	return `<caps><limits default="100" max="100"/><searching>
<search available="yes" supportedParams="q"/>${modes}</searching>
<categories><category id="2000" name="Movies"/><category id="5000" name="TV"/></categories></caps>`;
}

function item(title: string, attributes = ''): string {
	return `<item><title>${title}</title><guid>${title}</guid>
<link>https://newznab.example.test/getnzb/${title}.nzb</link>
<pubDate>Mon, 06 Oct 2025 12:00:00 +0000</pubDate>
<newznab:attr name="category" value="2040"/>${attributes}</item>`;
}

function answer(body: string) {
	return { body, status: 200, headers: new Headers({ 'content-type': 'text/xml' }), url: '' };
}

type PrivateApi = {
	executeWithTiering(
		indexer: IIndexer,
		criteria: SearchCriteria
	): Promise<{ releases: ReleaseResult[] }>;
	filterByIdOrTitleMatch(releases: ReleaseResult[], criteria: SearchCriteria): ReleaseResult[];
};

/** Runs a search and returns the requests sent and the titles that pass the result check. */
async function search(
	criteria: SearchCriteria,
	caps: string | null,
	items: (params: URLSearchParams) => string = () => ''
) {
	const requests: URLSearchParams[] = [];
	httpGet.mockImplementation(async (url: string) => {
		const params = new URL(url).searchParams;
		if (params.get('t') === 'caps') {
			if (caps === null) throw new Error('caps unavailable');
			return answer(caps);
		}
		requests.push(params);
		return answer(
			`<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>${items(params)}</channel></rss>`
		);
	});

	const loader = new YamlDefinitionLoader(resolve('data/indexers/definitions'));
	await loader.loadOne(resolve('data/indexers/definitions/newznab.yaml'));
	const id = crypto.randomUUID();
	const indexer = await new YamlIndexerFactory(loader).createIndexer({
		id,
		name: 'Test server',
		definitionId: 'newznab',
		protocol: 'usenet',
		baseUrl: `https://${id}.test/api`,
		alternateUrls: [],
		enabled: true,
		priority: 25,
		enableAutomaticSearch: true,
		enableInteractiveSearch: true,
		settings: { apikey: 'secret-key' }
	} as IndexerConfig);

	const orchestrator = new SearchOrchestrator() as unknown as PrivateApi;
	const { releases } = await orchestrator.executeWithTiering(indexer, criteria);
	return {
		requests,
		kept: orchestrator.filterByIdOrTitleMatch(releases, criteria).map((release) => release.title)
	};
}

const movie: SearchCriteria = {
	searchType: 'movie',
	query: 'The Example',
	searchTitles: ['The Example'],
	year: 2020,
	imdbId: 'tt1234567'
};
const episode: SearchCriteria = {
	searchType: 'tv',
	query: 'My Show',
	tvdbId: 123456,
	season: 1,
	episode: 5
};

describe('Newznab ID search', () => {
	beforeEach(() => {
		httpGet.mockReset();
		getNewznabCapabilitiesProvider().clearAllCache();
	});

	it('leaves the title out when the server offers the mode and the ID', async () => {
		const caps = capsXml(MOVIE_MODE + TV_MODE);

		const movieSearch = await search(movie, caps);
		const tvSearch = await search(episode, caps);

		expect(movieSearch.requests[0].get('imdbid')).toBe('1234567');
		expect(movieSearch.requests[0].has('q')).toBe(false);
		expect(tvSearch.requests[0].get('tvdbid')).toBe('123456');
		expect(tvSearch.requests[0].has('q')).toBe(false);
	});

	it.each([
		['does not list the search modes', capsXml('')],
		[
			'marks the search modes unavailable',
			capsXml('<movie-search available="no"/><tv-search available="no"/>')
		],
		['cannot be asked for its capabilities', null]
	])('keeps the title when the server %s', async (_case, caps) => {
		const movieSearch = await search(movie, caps);
		const tvSearch = await search(episode, caps);

		expect(movieSearch.requests[0].get('q')).toBe('The Example 2020');
		expect(tvSearch.requests[0].get('q')).toBe('My Show S01E05');
	});

	it('keeps a release with a translated title that the server ties to the ID', async () => {
		const { requests, kept } = await search(movie, capsXml(MOVIE_MODE), (params) =>
			// Newznab servers name the IDs only in the extended answer.
			item(
				'Das.Beispiel.2020.German.1080p.WEB-DL-GRP',
				params.get('extended') === '1' ? '<newznab:attr name="imdb" value="1234567"/>' : ''
			)
		);

		expect(kept).toEqual(['Das.Beispiel.2020.German.1080p.WEB-DL-GRP']);
		expect(requests).toHaveLength(1);
	});

	it('drops a translated title without an ID unless it is a known title', async () => {
		const items = () => item('Das.Beispiel.2020.German.1080p.WEB-DL-GRP');

		const unknown = await search(movie, capsXml(MOVIE_MODE), items);
		const known = await search(
			{ ...movie, searchTitles: ['The Example', 'Das Beispiel'] },
			capsXml(MOVIE_MODE),
			items
		);

		expect(unknown.kept).toEqual([]);
		expect(known.kept).toEqual(['Das.Beispiel.2020.German.1080p.WEB-DL-GRP']);
	});

	describe('counts every request, so a title search', () => {
		const NO_IDS = capsXml('');
		const movie: SearchCriteria = { searchType: 'movie', query: 'The Example', year: 2020 };
		const episode: SearchCriteria = {
			searchType: 'tv',
			query: 'My Show',
			season: 1,
			episode: 5
		};
		const queries = (requests: URLSearchParams[]) => requests.map((params) => params.get('q'));

		it.each([
			['a movie', movie, 'The Example 2020', 'The.Example.2020.1080p.WEB-DL-GROUP'],
			['an episode', episode, 'My Show S01E05', 'My.Show.S01E05.1080p.WEB-DL-GROUP']
		])('for %s stops at the first answer', async (_case, criteria, query, title) => {
			const { requests, kept } = await search(criteria, NO_IDS, () => item(title));
			expect(queries(requests)).toEqual([query]);
			expect(kept).toEqual([title]);
		});

		it.each([
			['a movie', movie, ['The Example 2020', 'The Example']],
			['an episode', episode, ['My Show S01E05', 'My Show']]
		])('for %s goes on with less when nothing is found', async (_case, criteria, expected) => {
			const { requests } = await search(criteria, NO_IDS);
			expect(queries(requests)).toEqual(expected);
		});
	});
});
