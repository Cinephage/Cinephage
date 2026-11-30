import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { livetvAccounts, livetvChannels } from '#lib/server/db/schema.js';
import { reconcileProviderChannels, type ProviderChannelRow } from './channel-reconciler.js';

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

beforeEach(() => {
	// Children first: channels reference the account row.
	testDb.db.delete(livetvChannels).run();
	testDb.db.delete(livetvAccounts).run();
});

afterAll(() => {
	destroyTestDb(testDb);
});

function seedAccount(id: string): void {
	testDb.db
		.insert(livetvAccounts)
		.values({ id, name: `Account ${id}`, providerType: 'xstream' })
		.run();
}

function row(externalId: string, name: string): ProviderChannelRow {
	return { externalId, name };
}

function channelsOf(accountId: string) {
	return testDb.db
		.select()
		.from(livetvChannels)
		.all()
		.filter((channel) => channel.accountId === accountId);
}

describe('reconcileProviderChannels', () => {
	it('inserts a provider id once when the provider returns it twice', async () => {
		// XStream lists a stream under two categories, so the same stream_id
		// arrives twice in one sync. The unique index on
		// (account_id, external_id) used to abort the whole sync on the second
		// copy because the first insert was never recorded (#721).
		seedAccount('acc-dupes');

		const result = await reconcileProviderChannels({
			accountId: 'acc-dupes',
			providerType: 'xstream',
			rows: [row('100', 'First seen'), row('200', 'Second'), row('100', 'Last seen')]
		});

		expect(result).toEqual({ added: 2, updated: 0, total: 2 });

		const stored = channelsOf('acc-dupes');
		expect(stored.map((c) => c.externalId).sort()).toEqual(['100', '200']);
		// Last occurrence wins.
		expect(stored.find((c) => c.externalId === '100')?.name).toBe('Last seen');
	});

	it('is idempotent: a second run over the same list updates, never re-inserts', async () => {
		seedAccount('acc-resync');
		const rows = [row('1', 'A'), row('2', 'B')];

		const first = await reconcileProviderChannels({
			accountId: 'acc-resync',
			providerType: 'stalker',
			rows
		});
		expect(first).toEqual({ added: 2, updated: 0, total: 2 });

		const second = await reconcileProviderChannels({
			accountId: 'acc-resync',
			providerType: 'stalker',
			rows: [row('1', 'A renamed'), row('2', 'B')]
		});
		expect(second).toEqual({ added: 0, updated: 2, total: 2 });

		const stored = channelsOf('acc-resync');
		expect(stored).toHaveLength(2);
		expect(stored.find((c) => c.externalId === '1')?.name).toBe('A renamed');
		// The row identity survives a re-sync, so lineup and EPG references hold.
		expect(stored.every((c) => c.providerType === 'stalker')).toBe(true);
	});

	it('keeps the same external id separate per account', async () => {
		seedAccount('acc-a');
		seedAccount('acc-b');

		await reconcileProviderChannels({
			accountId: 'acc-a',
			providerType: 'm3u',
			rows: [row('shared-id', 'From A')]
		});
		await reconcileProviderChannels({
			accountId: 'acc-b',
			providerType: 'm3u',
			rows: [row('shared-id', 'From B')]
		});

		expect(channelsOf('acc-a')).toHaveLength(1);
		expect(channelsOf('acc-b')).toHaveLength(1);
		expect(channelsOf('acc-a')[0]?.name).toBe('From A');
		expect(channelsOf('acc-b')[0]?.name).toBe('From B');
	});
});
