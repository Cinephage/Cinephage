import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import {
	channelCategories,
	channelLineupItems,
	epgPrograms,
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

const { getPlayerChannel, getPlayerGuide, getPlayerInfo, listPlayerChannels } =
	await import('./player-live.js');

const HOUR_MS = 60 * 60 * 1000;

function iso(offsetMs: number): string {
	return new Date(nowMs + offsetMs).toISOString();
}

let nowMs = Date.now();

beforeEach(() => {
	nowMs = Date.now();
	testDb.db.delete(epgPrograms).run();
	testDb.db.delete(channelLineupItems).run();
	testDb.db.delete(livetvChannels).run();
	testDb.db.delete(channelCategories).run();
	testDb.db.delete(livetvAccounts).run();

	testDb.db
		.insert(livetvAccounts)
		.values({ id: 'acct-1', name: 'Test M3U', providerType: 'm3u' })
		.run();
	testDb.db
		.insert(channelCategories)
		.values({ id: 'cat-1', name: 'News', position: 1, color: '#38bdf8' })
		.run();
	testDb.db
		.insert(livetvChannels)
		.values([
			{
				id: 'chan-1',
				accountId: 'acct-1',
				providerType: 'm3u',
				externalId: 'c1',
				name: 'News One',
				number: '12 HD',
				logo: 'https://logo.test/one.png'
			},
			{
				id: 'chan-2',
				accountId: 'acct-1',
				providerType: 'm3u',
				externalId: 'c2',
				name: 'Movies Two',
				number: '7'
			},
			{
				id: 'chan-3',
				accountId: 'acct-1',
				providerType: 'm3u',
				externalId: 'c3',
				name: 'Sports Three'
			}
		])
		.run();
	testDb.db
		.insert(channelLineupItems)
		.values([
			{
				id: 'item-1',
				accountId: 'acct-1',
				channelId: 'chan-1',
				position: 1,
				channelNumber: 10,
				categoryId: 'cat-1'
			},
			{
				id: 'item-2',
				accountId: 'acct-1',
				channelId: 'chan-2',
				position: 2,
				channelNumber: 5,
				customName: 'Renamed Two',
				customLogo: 'https://logo.test/custom.png'
			},
			{
				id: 'item-3',
				accountId: 'acct-1',
				channelId: 'chan-3',
				position: 3,
				channelNumber: 20,
				epgSourceChannelId: 'chan-1'
			}
		])
		.run();
	testDb.db
		.insert(epgPrograms)
		.values([
			{
				id: 'epg-1',
				channelId: 'chan-1',
				externalChannelId: 'c1',
				accountId: 'acct-1',
				providerType: 'm3u',
				title: 'Evening News',
				description: 'The day in review',
				category: 'News',
				startTime: iso(-30 * 60 * 1000),
				endTime: iso(30 * 60 * 1000),
				duration: 3600
			},
			{
				id: 'epg-2',
				channelId: 'chan-1',
				externalChannelId: 'c1',
				accountId: 'acct-1',
				providerType: 'm3u',
				title: 'Late Bulletin',
				description: null,
				category: 'News',
				startTime: iso(30 * 60 * 1000),
				endTime: iso(90 * 60 * 1000),
				duration: 3600
			},
			{
				id: 'epg-3',
				channelId: 'chan-1',
				externalChannelId: 'c1',
				accountId: 'acct-1',
				providerType: 'm3u',
				title: 'Tomorrow News',
				description: null,
				category: 'News',
				startTime: iso(24 * HOUR_MS),
				endTime: iso(25 * HOUR_MS),
				duration: 3600
			},
			{
				id: 'epg-4',
				channelId: 'chan-2',
				externalChannelId: 'c2',
				accountId: 'acct-1',
				providerType: 'm3u',
				title: 'Tomorrow Movie',
				description: null,
				category: 'Movies',
				startTime: iso(24 * HOUR_MS),
				endTime: iso(26 * HOUR_MS),
				duration: 7200
			}
		])
		.run();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('player Live TV read model', () => {
	it('reports capability and guide bounds', async () => {
		const info = await getPlayerInfo();

		expect(info.enabled).toBe(true);
		expect(info.channelCount).toBe(3);
		expect(info.capabilities).toEqual({ hls: true, ts: true, catchup: false, categories: true });
		expect(info.guide.start).toBe(iso(-30 * 60 * 1000));
		expect(info.guide.end).toBe(iso(26 * HOUR_MS));
		expect(Number.isNaN(Date.parse(info.serverTime))).toBe(false);
	});

	it('lists the lineup in order with numbers, category and now/next', async () => {
		const { total, channels } = await listPlayerChannels();

		expect(total).toBe(3);
		expect(channels.map((channel) => channel.id)).toEqual(['item-1', 'item-2', 'item-3']);

		const first = channels[0]!;
		expect(first.number).toBe(10);
		expect(first.name).toBe('News One');
		expect(first.logo).toBe('https://logo.test/one.png');
		expect(first.category).toEqual({ id: 'cat-1', name: 'News', color: '#38bdf8' });
		expect(first.now?.title).toBe('Evening News');
		expect(first.now?.description).toBe('The day in review');
		expect(first.now?.progress).toBeGreaterThan(0);
		expect(first.now?.progress).toBeLessThan(1);
		expect(first.next?.title).toBe('Late Bulletin');

		const second = channels[1]!;
		expect(second.number).toBe(5);
		expect(second.name).toBe('Renamed Two');
		expect(second.logo).toBe('https://logo.test/custom.png');
		expect(second.category).toBeNull();
		expect(second.now).toBeNull();

		// item-3 has no guide of its own; the override borrows chan-1's.
		const third = channels[2]!;
		expect(third.now?.title).toBe('Evening News');
		expect(third.number).toBe(20);
	});

	it('filters by query, category and ids, and pages the filtered set', async () => {
		expect((await listPlayerChannels({ q: 'news' })).channels.map((c) => c.id)).toEqual(['item-1']);
		expect((await listPlayerChannels({ category: 'cat-1' })).channels.map((c) => c.id)).toEqual([
			'item-1'
		]);
		expect((await listPlayerChannels({ category: 'NEWS' })).total).toBe(1);
		expect((await listPlayerChannels({ ids: ['item-2'] })).total).toBe(1);

		const page = await listPlayerChannels({ start: 1, limit: 1 });
		expect(page.total).toBe(3);
		expect(page.channels.map((c) => c.id)).toEqual(['item-2']);
	});

	it('returns one channel by id, or null when it is not in the lineup', async () => {
		expect((await getPlayerChannel('item-2'))?.name).toBe('Renamed Two');
		expect(await getPlayerChannel('missing')).toBeNull();
	});

	it('serves the guide keyed by lineup item id', async () => {
		const start = new Date(nowMs);
		const end = new Date(nowMs + 2 * HOUR_MS);
		const guide = await getPlayerGuide({ start, end });

		expect(guide.channels).toEqual(['item-1', 'item-2', 'item-3']);
		expect(guide.programmes['item-1']?.map((p) => p.title)).toEqual([
			'Evening News',
			'Late Bulletin'
		]);
		expect(guide.programmes['item-2']).toEqual([]);
		// Override: item-3 reads chan-1's guide under its own id.
		expect(guide.programmes['item-3']?.map((p) => p.title)).toEqual([
			'Evening News',
			'Late Bulletin'
		]);

		const scoped = await getPlayerGuide({
			start,
			end: new Date(nowMs + 48 * HOUR_MS),
			channelIds: ['item-2']
		});
		expect(scoped.channels).toEqual(['item-2']);
		expect(Object.keys(scoped.programmes)).toEqual(['item-2']);
		expect(scoped.programmes['item-2']?.map((p) => p.title)).toEqual(['Tomorrow Movie']);
	});
});
