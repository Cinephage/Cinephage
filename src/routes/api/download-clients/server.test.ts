import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../test/api-helper';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper';
import { downloadClients } from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';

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

const collectionRoute = await import('./+server');
const itemRoute = await import('./[id]/+server');

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	testDb.db.delete(downloadClients).run();
});

describe('download client API music category', () => {
	it('stores it on create and changes and clears it on update', async () => {
		const created = await api.post<{ client: DownloadClient }>(collectionRoute.POST, {
			name: 'qBit',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080,
			musicCategory: 'tunes'
		});
		const { id } = created.data.client;
		expect(created.data.client.categoryMap?.music).toBe('tunes');

		const changed = await api.put<{ client: DownloadClient }>(
			itemRoute.PUT,
			{ musicCategory: 'audio' },
			{ params: { id } }
		);
		expect(changed.data.client.categoryMap?.music).toBe('audio');

		const cleared = await api.put<{ client: DownloadClient }>(
			itemRoute.PUT,
			{ musicCategory: null },
			{ params: { id } }
		);
		expect(cleared.data.client.categoryMap).toEqual({ movie: 'movies', tv: 'tv' });
	});
});
