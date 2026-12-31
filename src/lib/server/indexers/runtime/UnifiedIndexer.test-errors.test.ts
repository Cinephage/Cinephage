/**
 * The connection test must tell a refused request apart from a server that
 * cannot be reached, or a wrong API key sends people to check their network.
 */

import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader';

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({
		initialize: vi.fn(),
		recordSuccess: vi.fn(),
		recordFailure: vi.fn(),
		getStatusSync: () => ({ priority: 25 })
	})
}));

import { isQuotaExceededMessage } from '../status/types';
import { UnifiedIndexer } from './UnifiedIndexer';

const definitionPath = resolve('data/indexers/definitions/newznab.yaml');

async function createIndexer() {
	const loaded = await new YamlDefinitionLoader(dirname(definitionPath)).loadOne(definitionPath);
	const id = crypto.randomUUID();
	return new UnifiedIndexer({
		record: {
			id,
			name: 'Newznab',
			definitionId: 'newznab',
			// A host per test: the host rate limiter is shared by the whole process.
			baseUrl: `https://${id}.test`,
			enabled: true,
			priority: 25,
			settings: null
		} as IndexerRecord,
		definition: loaded!.definition,
		settings: { apikey: 'wrong-key' }
	});
}

describe('indexer connection test errors', () => {
	beforeEach(() => {
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		fetchMock.mockReset();
	});

	it.each([
		[401, 'Unauthorized'],
		[403, 'Forbidden']
	])('reports HTTP %i as failed authentication', async (status, statusText) => {
		fetchMock.mockImplementation(async () => new Response('', { status, statusText }));

		await expect((await createIndexer()).test()).rejects.toThrow(/^Authentication failed$/);
	});

	// Newznab servers answer 429 without a text once the daily limit is used up.
	it('reports HTTP 429 as a used up limit, so the search pauses the indexer', async () => {
		fetchMock.mockImplementation(async () => new Response('', { status: 429 }));

		const error = await (
			await createIndexer()
		)
			.search({ searchType: 'movie', query: 'Dune' })
			.catch((e: Error) => e);

		expect(error).toBeInstanceOf(Error);
		expect(isQuotaExceededMessage((error as Error).message)).toBe(true);
	}, 30000);

	it('still reports a server that does not answer as unreachable', async () => {
		fetchMock.mockRejectedValue(new TypeError('fetch failed'));

		await expect((await createIndexer()).test()).rejects.toThrow('Unable to reach indexer server');
	}, 30000);
});
