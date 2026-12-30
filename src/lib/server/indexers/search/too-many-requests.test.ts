/** A 429 pauses the indexer: for as long as it asks, or until its daily limit starts over. */

import { dirname, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { indexers, type IndexerRecord } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { getPersistentStatusTracker } = await import('../status');
const { UnifiedIndexer } = await import('../runtime/UnifiedIndexer');
const { SearchOrchestrator } = await import('./SearchOrchestrator');
const { YamlDefinitionLoader } = await import('../loader/YamlDefinitionLoader');

const definitionPath = resolve('data/indexers/definitions/newznab.yaml');
const fetchMock = vi.fn<(url: string) => Promise<Response>>();
const NOW = '2026-03-05T14:30:00.000Z';

/** Searches an indexer and returns when it is asked again. */
async function searchAndGetPause(alternateUrls: string[] = []) {
	const id = crypto.randomUUID();
	const baseUrl = `https://${id}.test`;
	testDb.db.insert(indexers).values({ id, name: 'N', definitionId: 'newznab', baseUrl }).run();
	const loaded = await new YamlDefinitionLoader(dirname(definitionPath)).loadOne(definitionPath);
	const indexer = new UnifiedIndexer({
		record: {
			id,
			name: 'N',
			definitionId: 'newznab',
			baseUrl,
			alternateUrls,
			enabled: true,
			priority: 25,
			settings: null
		} as unknown as IndexerRecord,
		definition: loaded!.definition,
		settings: { apikey: 'key' }
	});
	await new SearchOrchestrator().search([indexer], { searchType: 'movie', query: 'Dune' });
	const status = await getPersistentStatusTracker().getStatus(id);
	return { reason: status.disabledReason, until: status.disabledUntil?.toISOString() };
}

describe('an indexer that answers 429', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		vi.stubGlobal('fetch', fetchMock);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		fetchMock.mockReset();
	});
	afterAll(async () => {
		await getPersistentStatusTracker().shutdown();
		destroyTestDb(testDb);
	});

	it('is paused for the time in its Retry-After', async () => {
		fetchMock.mockImplementation(
			async () => new Response('', { status: 429, headers: { 'Retry-After': '600' } })
		);
		expect(await searchAndGetPause()).toEqual({
			reason: 'quota_exceeded',
			until: '2026-03-05T14:40:00.000Z'
		});
	});

	it('keeps that time when its other address does not answer', async () => {
		fetchMock.mockImplementation(async (url) => {
			if (url.includes('mirror')) return new Response('', { status: 404 });
			return new Response('', { status: 429, headers: { 'Retry-After': '600' } });
		});
		expect((await searchAndGetPause(['https://mirror.test'])).until).toBe(
			'2026-03-05T14:40:00.000Z'
		);
	});

	it('is paused until midnight UTC when it names no time', async () => {
		fetchMock.mockImplementation(async () => new Response('', { status: 429 }));
		expect(await searchAndGetPause()).toEqual({
			reason: 'quota_exceeded',
			until: '2026-03-06T00:00:00.000Z'
		});
	}, 30_000);
});
