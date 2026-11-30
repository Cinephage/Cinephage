import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';
import { eq } from 'drizzle-orm';
import { channelLineupItems, livetvAccounts, livetvChannels } from '#lib/server/db/schema.js';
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

/**
 * Four lineup items in slots 1..4:
 *  - i1: user number 4
 *  - i2: no user number, provider number "2"
 *  - i3: user number 1
 *  - i4: no user number, provider number "4 HD" (parses to 4; loses the tie
 *        to i1 on the current slot)
 */
function seedLineup(): void {
	testDb.db
		.insert(livetvAccounts)
		.values({ id: ACCOUNT_ID, name: 'Lineup test', providerType: 'xstream' })
		.run();

	const channels: Array<{ id: string; number: string | null; name: string }> = [
		{ id: 'c1', number: null, name: 'One' },
		{ id: 'c2', number: '2', name: 'Two' },
		{ id: 'c3', number: null, name: 'Three' },
		{ id: 'c4', number: '4 HD', name: 'Four' }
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
		{ id: 'i2', channelId: 'c2', position: 2, channelNumber: null },
		{ id: 'i3', channelId: 'c3', position: 3, channelNumber: 1 },
		{ id: 'i4', channelId: 'c4', position: 4, channelNumber: null }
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

function order(): string[] {
	return testDb.db
		.select()
		.from(channelLineupItems)
		.all()
		.sort((a, b) => a.position - b.position)
		.map((item) => item.id);
}

function positionOf(id: string): number | undefined {
	return testDb.db
		.select()
		.from(channelLineupItems)
		.all()
		.find((item) => item.id === id)?.position;
}

beforeEach(() => {
	testDb.db.delete(channelLineupItems).run();
	testDb.db.delete(livetvChannels).run();
	testDb.db.delete(livetvAccounts).run();
	seedLineup();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('ChannelLineupService.sortByChannelNumber', () => {
	it('orders by number, falling back to the provider number and then the slot', async () => {
		const result = await channelLineupService.sortByChannelNumber();

		// i3 (1) < i2 (provider 2) < i1 (4, was slot 1) < i4 (provider 4, slot 4)
		expect(order()).toEqual(['i3', 'i2', 'i1', 'i4']);
		expect(result).toEqual({ total: 4, reordered: 2 });
	});

	it('keeps channels with no number at all after the numbered ones', async () => {
		// Slot 1 has no number anyone chose: its slot is not a channel number,
		// so it must not tie with the channel the user numbered 1.
		testDb.db
			.update(channelLineupItems)
			.set({ channelNumber: null })
			.where(eq(channelLineupItems.id, 'i1'))
			.run();

		const result = await channelLineupService.sortByChannelNumber();

		expect(order()).toEqual(['i3', 'i2', 'i4', 'i1']);
		expect(result).toEqual({ total: 4, reordered: 3 });
	});

	it('puts a newly numbered channel ahead of the unnumbered ones', async () => {
		testDb.db
			.update(channelLineupItems)
			.set({ channelNumber: null })
			.where(eq(channelLineupItems.id, 'i1'))
			.run();
		await channelLineupService.sortByChannelNumber();

		await channelLineupService.updateChannel('i1', { channelNumber: 0 });

		expect(order()).toEqual(['i1', 'i3', 'i2', 'i4']);
	});

	it('is idempotent: a second sort rewrites nothing', async () => {
		await channelLineupService.sortByChannelNumber();
		const second = await channelLineupService.sortByChannelNumber();

		expect(second).toEqual({ total: 4, reordered: 0 });
		expect(order()).toEqual(['i3', 'i2', 'i1', 'i4']);
	});
});

describe('ChannelLineupService.updateChannel', () => {
	it('moves the row when its number is changed', async () => {
		// Slot 4 gets number 0 and must move to the front (#722).
		await channelLineupService.updateChannel('i4', { channelNumber: 0 });

		expect(order()).toEqual(['i4', 'i3', 'i2', 'i1']);
		expect(positionOf('i4')).toBe(1);
		expect(positionOf('i1')).toBe(4);
	});

	it('leaves the order alone when the number did not change', async () => {
		const before = order();

		// The edit modal sends every field, including an untouched number.
		await channelLineupService.updateChannel('i1', {
			channelNumber: 4,
			customName: 'Renamed'
		});

		expect(order()).toEqual(before);
		expect(positionOf('i1')).toBe(1);
	});

	it('leaves the order alone when only other fields change', async () => {
		const before = order();

		await channelLineupService.updateChannel('i3', { customName: 'Only a rename' });

		expect(order()).toEqual(before);
	});
});
