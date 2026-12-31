/**
 * SuperBits files lossless music under its own category (23, FLAC). An album
 * search has to ask for it and keep what comes back.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { SearchOrchestrator } from '../search/SearchOrchestrator.js';
import { getCategoriesForSearchType, type SearchCriteria } from '../types';

const getMock = vi.hoisted(() => vi.fn());

vi.mock('../http/IndexerHttp', async (importOriginal) => ({
	...(await importOriginal<typeof import('../http/IndexerHttp')>()),
	createIndexerHttp: () => ({ get: getMock, setCookies: vi.fn(), parseAndStoreCookies: vi.fn() })
}));
vi.mock('../auth/AuthManager', () => ({
	createAuthManager: () => ({
		requiresAuth: () => false,
		checkLoginNeeded: () => false,
		refreshCookieExpiration: vi.fn()
	})
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({
		initialize: vi.fn(),
		canUse: () => true,
		getStatusSync: () => ({ isEnabled: true, priority: 25 }),
		recordSuccess: vi.fn(),
		recordFailure: vi.fn()
	})
}));
vi.mock('../features.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../features.js')>();
	return { ...actual, getIndexerFeatures: async () => actual.NO_INDEXER_FEATURES };
});

const { UnifiedIndexer } = await import('../runtime/UnifiedIndexer.js');

/** As MusicSearchService builds it for an album. */
const album: SearchCriteria = {
	searchType: 'music',
	query: 'Some Artist Some Album',
	artist: 'Some Artist',
	album: 'Some Album',
	categories: getCategoriesForSearchType('music')
};
const movie: SearchCriteria = {
	searchType: 'movie',
	query: 'Some Movie',
	categories: getCategoriesForSearchType('movie')
};
const show: SearchCriteria = {
	searchType: 'tv',
	query: 'Some Show',
	categories: getCategoriesForSearchType('tv')
};

function row(id: number, category: number, name: string) {
	return {
		id,
		category,
		name,
		added: '2026-01-01 10:00:00',
		size: id * 100_000_000,
		numfiles: 10,
		seeders: 5,
		leechers: 0,
		frileech: 0,
		imdbid2: ''
	};
}

async function createIndexer(rows: ReturnType<typeof row>[] = []) {
	const path = resolve('data/indexers/definitions/superbits.yaml');
	const loaded = await new YamlDefinitionLoader(dirname(path)).loadOne(path);
	const record: IndexerRecord = {
		id: crypto.randomUUID(),
		name: 'SuperBits',
		definitionId: 'superbits',
		baseUrl: 'https://superbits.org/',
		isBuiltIn: false,
		enabled: true,
		upstreamEnabled: null,
		orphaned: false,
		alternateUrls: null,
		priority: 25,
		enableAutomaticSearch: true,
		enableInteractiveSearch: true,
		enableReleaseFeed: true,
		settings: null,
		protocolSettings: null,
		cachedCategories: null,
		additionalCategories: null,
		rateLimitPerMinute: null,
		dailyRequestLimit: null,
		dailyGrabLimit: null,
		createdAt: null,
		updatedAt: null
	};
	getMock.mockReset().mockImplementation(async (url: string) => ({
		url,
		status: 200,
		headers: new Headers(),
		body: JSON.stringify(rows)
	}));
	return new UnifiedIndexer({ record, definition: loaded!.definition, settings: {} });
}

async function requestedCategories(criteria: SearchCriteria) {
	const indexer = await createIndexer();
	await indexer.search(criteria);
	return getMock.mock.calls.map(([url]) => new URL(url).searchParams.getAll('categories[]'));
}

describe('SuperBits definition', () => {
	it('asks for the FLAC category in an album search', async () => {
		// 12, 13: MP3 and podcasts; 10: music videos; 9: audiobooks; 23: FLAC
		expect(await requestedCategories(album)).toEqual([['12', '13', '10', '9', '23']]);
	});

	it('keeps a result of the FLAC category in an album search', async () => {
		const indexer = await createIndexer([
			row(1, 12, 'Some_Artist-Some_Album-WEB-2026-GRP'),
			row(2, 23, 'Some Artist - Some Album (2026) [FLAC]')
		]);

		const result = await new SearchOrchestrator().search([indexer], album, { useCache: false });

		expect(
			Object.fromEntries(result.releases.map((release) => [release.title, release.categories]))
		).toEqual({
			'Some_Artist-Some_Album-WEB-2026-GRP': [3000],
			'Some Artist - Some Album (2026) [FLAC]': [3040]
		});
	});

	it('asks for the same categories as before for movies and TV', async () => {
		expect(await requestedCategories(movie)).toEqual([['25', '21', '4', '6', '24', '7', '5', '1']]);
		expect(await requestedCategories(show)).toEqual([['2', '8', '18', '26', '27', '28']]);
	});
});
