import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import {
	channelLineupBackups,
	channelLineupItems,
	livetvAccounts,
	livetvChannels
} from '#lib/server/db/schema.js';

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

import { suggestBackups } from './backup-suggestions';

function addChannel(accountId: string, name: string, countryCode?: string): void {
	testDb.db
		.insert(livetvChannels)
		.values({
			id: `${accountId}:${name}${countryCode ?? ''}`,
			accountId,
			providerType: countryCode ? 'cinephage-live' : 'm3u',
			externalId: `${name}${countryCode ?? ''}`,
			name,
			cinephageData: countryCode ? { countryCode } : undefined
		})
		.run();
}

/** Ids of what is suggested for the only lineup item, made of this channel. */
async function suggestedFor(channelId: string): Promise<string[] | undefined> {
	testDb.db
		.insert(channelLineupItems)
		.values({ id: 'item', accountId: 'home', channelId, position: 1, channelNumber: 1 })
		.run();
	return (await suggestBackups('item'))?.map(({ id }) => id);
}

beforeEach(() => {
	testDb.db.delete(channelLineupBackups).run();
	testDb.db.delete(channelLineupItems).run();
	testDb.db.delete(livetvChannels).run();
	testDb.db.delete(livetvAccounts).run();
	for (const id of ['home', 'other', 'off']) {
		testDb.db
			.insert(livetvAccounts)
			.values({ id, name: id, providerType: 'm3u', enabled: id !== 'off' })
			.run();
	}
});

afterAll(() => destroyTestDb(testDb));

describe('suggestBackups', () => {
	it('finds the name whatever the picture size, other accounts first', async () => {
		addChannel('home', 'Arté HD');
		addChannel('home', 'ARTE FHD');
		addChannel('other', 'arte (1080p) [Geo-blocked]');
		addChannel('other', 'arte Concert');
		addChannel('off', 'arte');

		expect(await suggestedFor('home:Arté HD')).toEqual([
			'other:arte (1080p) [Geo-blocked]',
			'home:ARTE FHD'
		]);
	});

	it('keeps apart names that only differ by a plus', async () => {
		addChannel('home', 'Canal+');
		addChannel('other', 'Canal');
		addChannel('other', 'Canal+ HD');

		expect(await suggestedFor('home:Canal+')).toEqual(['other:Canal+ HD']);
	});

	it('leaves out the channels of another country', async () => {
		addChannel('home', 'ESPN', 'US');
		addChannel('other', 'ESPN');
		addChannel('other', 'ESPN', 'BR');
		addChannel('other', 'ESPN', 'US');

		expect(await suggestedFor('home:ESPNUS')).toEqual(['other:ESPNUS', 'other:ESPN']);
	});

	it('reads the country that a playlist writes in front of the name', async () => {
		addChannel('home', 'FR| M6 FHD');
		addChannel('other', 'M6', 'FR');
		addChannel('other', 'M6', 'HU');
		addChannel('other', 'HU: M6');
		addChannel('other', '[FR] M6 HD');

		expect(await suggestedFor('home:FR| M6 FHD')).toEqual(['other:M6FR', 'other:[FR] M6 HD']);
	});

	it('leaves out the backups that the channel has', async () => {
		addChannel('home', 'Первый канал');
		addChannel('other', 'Первый канал HD');
		addChannel('other', 'Первый канал');
		addChannel('other', 'Пятый канал');
		expect(await suggestedFor('home:Первый канал')).toHaveLength(2);

		testDb.db
			.insert(channelLineupBackups)
			.values({
				lineupItemId: 'item',
				accountId: 'other',
				channelId: 'other:Первый канал',
				priority: 1
			})
			.run();
		expect((await suggestBackups('item'))?.map(({ id }) => id)).toEqual(['other:Первый канал HD']);
	});

	it('knows when the lineup has no such item', async () => {
		expect(await suggestBackups('gone')).toBeNull();
	});
});
