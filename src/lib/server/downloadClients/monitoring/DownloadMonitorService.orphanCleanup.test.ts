/**
 * Tests for DownloadMonitorService and SABnzbd's history archive.
 *
 * Drives the real SABnzbd client against a fake that behaves like SABnzbd 4.3+:
 * deleting a history job moves it to the archive, and `archive=1` lists it.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { createTestDb, destroyTestDb, clearTestDb } from '../../../../test/db-helper';
import { downloadClients, downloadQueue } from '#lib/server/db/schema.js';
import type { DownloadClient } from '#lib/types/downloadClient.js';
import { SABnzbdClient, type SABnzbdConfig } from '../sabnzbd/SABnzbdClient';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const getEnabledClients = vi.fn();
vi.mock('../DownloadClientManager', () => ({
	getDownloadClientManager: () => ({ getEnabledClients })
}));

const requestImport = vi.fn().mockResolvedValue({ status: 'pending' });
vi.mock('../import', () => ({
	importService: { requestImport }
}));

const { getDownloadMonitor } = await import('./DownloadMonitorService');

/** nzo_id -> whether the job is archived; undefined as before SABnzbd 4.3 */
let history: Map<string, boolean | undefined>;
let deleteRequests: string[];

function fakeSabnzbd(url: string) {
	const params = new URL(url).searchParams;
	let body: unknown = {};

	if (params.get('mode') === 'get_config') {
		body = { config: { misc: { complete_dir: '/downloads' }, categories: [] } };
	} else if (params.get('mode') === 'queue') {
		body = { queue: { slots: [], noofslots: 0 } };
	} else if (params.get('name') === 'delete') {
		const id = params.get('value')!;
		deleteRequests.push(id);
		history.set(id, true);
		body = { status: true };
	} else if (params.get('mode') === 'history') {
		const archived = params.get('archive') === '1';
		const slots = [...history]
			.filter(([, isArchived]) => Boolean(isArchived) === archived)
			.map(([id, isArchived]) => ({
				nzo_id: id,
				name: id,
				category: 'movies',
				status: 'Completed',
				storage: `/downloads/${id}`,
				bytes: 1024,
				completed: 1_700_000_000,
				fail_message: '',
				archive: isArchived
			}));
		body = { history: { slots, noofslots: slots.length } };
	}

	return Promise.resolve({ ok: true, text: async () => JSON.stringify(body) });
}

const instance = new SABnzbdClient({
	host: 'localhost',
	port: 8080,
	useSsl: false,
	apiKey: 'test-api-key'
} as SABnzbdConfig);

beforeEach(() => {
	clearTestDb(testDb);
	requestImport.mockClear();
	history = new Map();
	deleteRequests = [];
	vi.stubGlobal('fetch', vi.fn().mockImplementation(fakeSabnzbd));
	getEnabledClients.mockResolvedValue([
		{
			client: { id: 'sab', name: 'sab', movieCategory: 'movies', tvCategory: 'tv' },
			instance
		}
	]);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('cleanupOrphanedDownloads with the SABnzbd history archive', () => {
	it('removes a finished orphan once and leaves it alone afterwards', async () => {
		history.set('SABnzbd_nzo_orphan', false);
		const monitor = getDownloadMonitor();

		const first = await monitor.cleanupOrphanedDownloads();
		const second = await monitor.cleanupOrphanedDownloads();

		expect(first.removed.map((d) => d.hash)).toEqual(['SABnzbd_nzo_orphan']);
		expect(second.removed).toEqual([]);
		expect(second.skipped).toEqual([]);
		expect(deleteRequests).toEqual(['SABnzbd_nzo_orphan']);
	});

	it('keeps listing archived jobs, marked as removed', async () => {
		history.set('SABnzbd_nzo_archived', true);
		history.set('SABnzbd_nzo_live', false);
		history.set('SABnzbd_nzo_no_flag', undefined);

		const downloads = await instance.getDownloads();

		expect(Object.fromEntries(downloads.map((d) => [d.id, d.removed]))).toEqual({
			SABnzbd_nzo_archived: true,
			SABnzbd_nzo_live: false,
			SABnzbd_nzo_no_flag: false
		});
	});

	it('still imports an archived job that a queue row tracks', async () => {
		history.set('SABnzbd_nzo_unimported', true);
		await testDb.db.insert(downloadClients).values({
			id: 'sab',
			name: 'sab',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080
		});
		const [row] = await testDb.db
			.insert(downloadQueue)
			.values({
				downloadClientId: 'sab',
				downloadId: 'SABnzbd_nzo_unimported',
				title: 'SABnzbd_nzo_unimported',
				protocol: 'usenet',
				status: 'downloading'
			})
			.returning();

		// @ts-expect-error - exercising the private poll directly
		await getDownloadMonitor().pollClient(
			{ id: 'sab', implementation: 'sabnzbd' } as DownloadClient,
			instance,
			[row]
		);

		expect(requestImport).toHaveBeenCalledTimes(1);
		expect(requestImport).toHaveBeenCalledWith(row.id);
	});
});
