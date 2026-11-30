import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { livetvAccounts, livetvCategories, livetvChannels } from '#lib/server/db/schema.js';
import { XstreamProvider } from './XstreamProvider';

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

const CATEGORIES = [
	{ category_id: '1', category_name: 'News' },
	{ category_id: '2', category_name: 'Movies' }
];

// Stream 200 is listed in both categories, which is what an XStream-compatible
// provider does in the wild: the sync asks get_live_streams once per category.
const STREAMS_BY_CATEGORY: Record<string, unknown[]> = {
	'1': [
		{ stream_id: 100, name: 'News One', num: 1, stream_type: 'live', category_id: '1' },
		{
			stream_id: 200,
			name: 'Movies Two (news copy)',
			num: 2,
			stream_type: 'live',
			category_id: '1'
		}
	],
	'2': [{ stream_id: 200, name: 'Movies Two', num: 2, stream_type: 'live', category_id: '2' }]
};

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), {
		headers: { 'content-type': 'application/json' }
	});
}

function stubXstreamApi(): void {
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
		const url = new URL(String(input));
		const action = url.searchParams.get('action');
		if (action === 'get_live_categories') return jsonResponse(CATEGORIES);
		if (action === 'get_live_streams') {
			const categoryId = url.searchParams.get('category_id') ?? '';
			return jsonResponse(STREAMS_BY_CATEGORY[categoryId] ?? []);
		}
		return jsonResponse([]);
	});
}

function seedAccount(id: string): void {
	testDb.db
		.insert(livetvAccounts)
		.values({
			id,
			name: 'XStream test',
			providerType: 'xstream',
			xstreamConfig: {
				baseUrl: 'http://xstream.example.test',
				username: 'user',
				password: 'pass'
			}
		})
		.run();
}

function channelsOf(accountId: string) {
	return testDb.db
		.select()
		.from(livetvChannels)
		.all()
		.filter((channel) => channel.accountId === accountId);
}

beforeEach(() => {
	// Children first: channels and categories reference the account row.
	testDb.db.delete(livetvChannels).run();
	testDb.db.delete(livetvCategories).run();
	testDb.db.delete(livetvAccounts).run();
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('XstreamProvider.syncChannels duplicate provider ids', () => {
	it('completes when the provider returns the same stream_id in two categories', async () => {
		seedAccount('xstream-dupes');
		stubXstreamApi();

		const result = await new XstreamProvider().syncChannels('xstream-dupes');

		// Before the fix this answered success:false with
		// "UNIQUE constraint failed: livetv_channels.account_id,
		// livetv_channels.external_id", leaving partial rows behind.
		expect(result.success).toBe(true);
		expect(result.error).toBeUndefined();
		expect(result.channelsAdded).toBe(2);
		expect(result.channelsUpdated).toBe(0);

		const channels = channelsOf('xstream-dupes');
		expect(channels.map((c) => c.externalId).sort()).toEqual(['100', '200']);

		// Last occurrence wins, so the duplicate carries the category it was
		// last reported in.
		const duplicate = channels.find((c) => c.externalId === '200');
		expect(duplicate?.name).toBe('Movies Two');
		expect(duplicate?.providerCategoryId).toBe('2');

		// The account records a successful sync, which is what gates stale
		// cleanup and the EPG pass.
		const [account] = testDb.db.select().from(livetvAccounts).all();
		expect(account?.syncStatus).toBe('success');
		expect(account?.lastSyncError).toBeNull();
		// Distinct channels, not the three raw stream occurrences.
		expect(account?.channelCount).toBe(2);
	});

	it('re-syncs in place instead of re-inserting', async () => {
		seedAccount('xstream-resync');
		stubXstreamApi();

		const provider = new XstreamProvider();
		await provider.syncChannels('xstream-resync');
		const second = await provider.syncChannels('xstream-resync');

		expect(second.success).toBe(true);
		expect(second.channelsAdded).toBe(0);
		expect(second.channelsUpdated).toBe(2);
		expect(channelsOf('xstream-resync')).toHaveLength(2);
	});
});
