/** Tests persisted Live TV lineup order after sorting, dragging, and editing. */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { callHandlerRaw } from '../../../../test/api-helper';
import { eq } from 'drizzle-orm';
import {
	channelLineupBackups,
	channelLineupItems,
	livetvAccounts,
	livetvChannels
} from '#lib/server/db/schema.js';
import { syncSchema } from '#lib/server/db/schema-sync.js';
import { PUT } from '../../../../routes/api/livetv/lineup/[id]/+server';
import { GET as getPlaylist } from '../../../../routes/api/livetv/playlist.m3u/+server';
import { reconcileProviderChannels } from '../providers/channel-reconciler.js';
import { channelLineupService } from './ChannelLineupService';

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

const ACCOUNT_ID = 'acc-lineup';

function seedLineup(): void {
	testDb.db
		.insert(livetvAccounts)
		.values({ id: ACCOUNT_ID, name: 'Lineup test', providerType: 'xstream' })
		.run();

	const channels: Array<{ id: string; number: string | null; name: string }> = [
		{ id: 'c1', number: null, name: 'One' },
		{ id: 'c2', number: '2', name: 'Two' },
		{ id: 'c3', number: null, name: 'Three' },
		{ id: 'c4', number: '80 HD', name: 'Four' }
	];
	for (const channel of channels) {
		testDb.db
			.insert(livetvChannels)
			.values({
				id: channel.id,
				accountId: ACCOUNT_ID,
				providerType: 'xstream',
				externalId: channel.id,
				name: channel.name,
				number: channel.number
			})
			.run();
	}

	const items = [
		{ id: 'i1', channelId: 'c1', position: 1, channelNumber: 4 },
		{ id: 'i2', channelId: 'c2', position: 2, channelNumber: 20 },
		{ id: 'i3', channelId: 'c3', position: 3, channelNumber: 50 },
		{ id: 'i4', channelId: 'c4', position: 4, channelNumber: 80 }
	];
	for (const item of items) {
		testDb.db
			.insert(channelLineupItems)
			.values({
				id: item.id,
				accountId: ACCOUNT_ID,
				channelId: item.channelId,
				position: item.position,
				channelNumber: item.channelNumber
			})
			.run();
	}
}

async function numberedLineup() {
	return (await channelLineupService.getLineup()).map(({ id, position, channelNumber }) => ({
		id,
		position,
		channelNumber
	}));
}

beforeEach(() => {
	testDb.db.delete(channelLineupBackups).run();
	testDb.db.delete(channelLineupItems).run();
	testDb.db.delete(livetvChannels).run();
	testDb.db.delete(livetvAccounts).run();
	seedLineup();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('ChannelLineupService.reorderLineup', () => {
	it('swaps selected number slots for the saved lineup and playlist without changing hidden rows', async () => {
		await channelLineupService.reorderLineup(['i4', 'i1']);

		expect(await numberedLineup()).toEqual([
			{ id: 'i4', position: 1, channelNumber: 4 },
			{ id: 'i2', position: 2, channelNumber: 20 },
			{ id: 'i3', position: 3, channelNumber: 50 },
			{ id: 'i1', position: 4, channelNumber: 80 }
		]);
		const { status, response } = await callHandlerRaw(getPlaylist, 'GET', undefined, {
			url: 'http://localhost/api/livetv/playlist.m3u'
		});
		expect(status).toBe(200);
		const playlist = await response.text();
		expect(playlist).toMatch(/tvg-name="Four" tvg-chno="4"/);
		expect(playlist).toMatch(/tvg-name="One" tvg-chno="80"/);
	});
});

describe('ChannelLineupService.updateChannel', () => {
	it('moves the row when its number is changed', async () => {
		// Slot 4 gets number 0 and must move to the front (#722).
		const { status } = await callHandlerRaw(
			PUT,
			'PUT',
			{ channelNumber: 0 },
			{ params: { id: 'i4' } }
		);
		expect(status).toBe(200);

		expect(await numberedLineup()).toEqual([
			{ id: 'i4', position: 1, channelNumber: 0 },
			{ id: 'i1', position: 2, channelNumber: 4 },
			{ id: 'i2', position: 3, channelNumber: 20 },
			{ id: 'i3', position: 4, channelNumber: 50 }
		]);
	});

	it('returns a 409 for a used number without saving other fields in that request', async () => {
		const { status, response } = await callHandlerRaw(
			PUT,
			'PUT',
			{ channelNumber: 20, customName: 'Not saved' },
			{ params: { id: 'i1' } }
		);
		expect(status).toBe(409);
		expect(await response.json()).toMatchObject({
			code: 'CHANNEL_NUMBER_CONFLICT',
			error: 'Channel number 20 is already in use'
		});
		expect(await channelLineupService.getChannelById('i1')).toMatchObject({
			position: 1,
			channelNumber: 4,
			customName: null
		});
	});

	it('resets to an available provider number or another free slot when cleared', async () => {
		await channelLineupService.updateChannel('i2', { channelNumber: null });
		expect((await numberedLineup())[0]).toEqual({ id: 'i2', position: 1, channelNumber: 2 });

		await reconcileProviderChannels({
			accountId: ACCOUNT_ID,
			providerType: 'xstream',
			rows: [{ externalId: 'c4', number: '4', name: 'Four' }]
		});
		expect(await channelLineupService.getChannelById('i4')).toMatchObject({ channelNumber: 80 });
		await channelLineupService.updateChannel('i4', { channelNumber: null });
		expect(await channelLineupService.getChannelById('i4')).toMatchObject({ channelNumber: 1 });
		expect(await channelLineupService.getChannelById('i1')).toMatchObject({ channelNumber: 4 });
	});

	it('leaves the order alone when the number did not change', async () => {
		const before = await numberedLineup();
		await channelLineupService.updateChannel('i1', { channelNumber: 4, customName: 'Renamed' });
		await channelLineupService.updateChannel('i3', { customName: 'Only a rename' });
		expect(await numberedLineup()).toEqual(before);
	});
});

it('adds channels atomically, reserving free provider numbers before fallback slots', async () => {
	testDb.db
		.insert(livetvChannels)
		.values([
			{
				id: 'c5',
				accountId: ACCOUNT_ID,
				providerType: 'xstream',
				externalId: '5',
				name: 'Five',
				number: '4'
			},
			{
				id: 'c6',
				accountId: ACCOUNT_ID,
				providerType: 'xstream',
				externalId: '6',
				name: 'Six',
				number: '5'
			}
		])
		.run();
	const channels = ['c5', 'c6'].map((channelId) => ({ accountId: ACCOUNT_ID, channelId }));
	await expect(
		channelLineupService.addToLineup({
			channels: [...channels, { accountId: ACCOUNT_ID, channelId: 'missing' }]
		})
	).rejects.toThrow('Channel not found');
	expect(await channelLineupService.getLineupCount()).toBe(4);

	expect(await channelLineupService.addToLineup({ channels })).toEqual({ added: 2, skipped: 0 });
	expect(
		(await channelLineupService.getLineup()).map(({ channelId, channelNumber }) => [
			channelId,
			channelNumber
		])
	).toEqual([
		['c5', 1],
		['c1', 4],
		['c6', 5],
		['c2', 20],
		['c3', 50],
		['c4', 80]
	]);
});

it('repairs legacy duplicates, missing and invalid numbers without changing guide or backup links', async () => {
	testDb.db
		.update(channelLineupItems)
		.set({ epgId: 'stable-guide' })
		.where(eq(channelLineupItems.id, 'i3'))
		.run();
	testDb.db
		.insert(channelLineupBackups)
		.values({
			id: 'backup-link',
			lineupItemId: 'i3',
			channelId: 'c4',
			accountId: ACCOUNT_ID,
			priority: 1
		})
		.run();
	const sqlite = testDb.sqlite;
	sqlite.exec(`
		DROP TRIGGER lineup_channel_number_insert;
		DROP TRIGGER lineup_channel_number_update;
		DROP INDEX idx_lineup_channel_number;
		DELETE FROM schema_migrations WHERE version = 207;
		UPDATE channel_lineup_items SET channel_number = CASE id
			WHEN 'i1' THEN 4
			WHEN 'i2' THEN NULL
			WHEN 'i3' THEN 4
			WHEN 'i4' THEN -5
		END;
	`);
	testDb.db.update(livetvChannels).set({ number: '4' }).where(eq(livetvChannels.id, 'c2')).run();

	syncSchema(sqlite);
	syncSchema(sqlite);
	expect(await numberedLineup()).toEqual([
		{ id: 'i2', position: 1, channelNumber: 2 },
		{ id: 'i3', position: 2, channelNumber: 3 },
		{ id: 'i1', position: 3, channelNumber: 4 },
		{ id: 'i4', position: 4, channelNumber: 80 }
	]);
	expect(await channelLineupService.getChannelById('i3')).toMatchObject({ epgId: 'stable-guide' });
	expect(testDb.db.select().from(channelLineupBackups).get()).toMatchObject({ lineupItemId: 'i3' });
	const setNumber = sqlite.prepare(
		'UPDATE channel_lineup_items SET channel_number = ? WHERE id = ?'
	);
	expect(() => setNumber.run(4, 'i2')).toThrow(/UNIQUE/);
	expect(() => setNumber.run(1.5, 'i2')).toThrow('Invalid Live TV channel number');
	expect(() => setNumber.run(null, 'i2')).toThrow('Invalid Live TV channel number');
});
