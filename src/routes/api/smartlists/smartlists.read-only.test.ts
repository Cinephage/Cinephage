import { afterAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { api } from '../../../test/api-helper.js';
import { rootFolders } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

const mocks = vi.hoisted(() => ({
	createSmartList: vi.fn(),
	getSmartList: vi.fn(),
	updateSmartList: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('#lib/server/smartlists/index.js', () => ({
	getSmartListService: () => mocks
}));

const { POST } = await import('./+server.js');
const { PUT } = await import('./[id]/+server.js');

afterAll(() => {
	destroyTestDb(testDb);
});

async function insertRootFolder(readOnly: boolean): Promise<string> {
	const id = randomUUID();
	await testDb.db.insert(rootFolders).values({
		id,
		path: `/tmp/opencode/smartlist-${id}`,
		mediaType: 'movie',
		name: readOnly ? 'read-only-folder' : 'writable-folder',
		readOnly
	});
	return id;
}

describe('POST /api/smartlists read-only guard', () => {
	it('rejects a read-only root folder when Auto Search is enabled', async () => {
		const readOnlyFolderId = await insertRootFolder(true);

		const { status, data } = await api.post(POST, {
			name: 'My List',
			mediaType: 'movie',
			filters: {},
			autoAddBehavior: 'add_only',
			rootFolderId: readOnlyFolderId
		});

		expect(status).toBe(400);
		expect(data).toMatchObject({ error: expect.stringMatching(/read-only/i) });
		expect(mocks.createSmartList).not.toHaveBeenCalled();

		await testDb.db.delete(rootFolders).where(eq(rootFolders.id, readOnlyFolderId));
	});

	it('accepts a writable root folder and creates the list', async () => {
		const writableFolderId = await insertRootFolder(false);
		mocks.createSmartList.mockResolvedValueOnce({ id: 'list-1', name: 'My List' });

		const { status } = await api.post(POST, {
			name: 'My List',
			mediaType: 'movie',
			filters: {},
			autoAddBehavior: 'add_only',
			rootFolderId: writableFolderId
		});

		expect(status).toBe(201);
		expect(mocks.createSmartList).toHaveBeenCalledWith(
			expect.objectContaining({ rootFolderId: writableFolderId })
		);

		await testDb.db.delete(rootFolders).where(eq(rootFolders.id, writableFolderId));
	});
});

describe('PUT /api/smartlists/[id] read-only guard', () => {
	it('rejects pointing a list at a read-only root folder', async () => {
		const readOnlyFolderId = await insertRootFolder(true);
		mocks.getSmartList.mockResolvedValueOnce({
			id: 'list-1',
			mediaType: 'movie',
			autoAddBehavior: 'add_only',
			rootFolderId: null
		});

		const { status, data } = await api.put(
			PUT,
			{ rootFolderId: readOnlyFolderId },
			{ params: { id: 'list-1' } }
		);

		expect(status).toBe(400);
		expect(data).toMatchObject({ error: expect.stringMatching(/read-only/i) });
		expect(mocks.updateSmartList).not.toHaveBeenCalled();

		await testDb.db.delete(rootFolders).where(eq(rootFolders.id, readOnlyFolderId));
	});

	it('accepts a writable root folder and updates the list', async () => {
		const writableFolderId = await insertRootFolder(false);
		mocks.getSmartList.mockResolvedValueOnce({
			id: 'list-1',
			mediaType: 'movie',
			autoAddBehavior: 'add_only',
			rootFolderId: null
		});
		mocks.updateSmartList.mockResolvedValueOnce({
			id: 'list-1',
			mediaType: 'movie',
			rootFolderId: writableFolderId
		});

		const { status } = await api.put(
			PUT,
			{ rootFolderId: writableFolderId },
			{ params: { id: 'list-1' } }
		);

		expect(status).toBe(200);
		expect(mocks.updateSmartList).toHaveBeenCalledWith(
			'list-1',
			expect.objectContaining({ rootFolderId: writableFolderId })
		);

		await testDb.db.delete(rootFolders).where(eq(rootFolders.id, writableFolderId));
	});
});

describe('PUT /api/smartlists/[id] preset clearing', () => {
	it('passes an explicit null presetId/presetProvider through to the service', async () => {
		mocks.getSmartList.mockResolvedValueOnce({
			id: 'list-1',
			mediaType: 'movie',
			autoAddBehavior: 'disabled',
			rootFolderId: null
		});
		mocks.updateSmartList.mockResolvedValueOnce({ id: 'list-1' });

		const { status } = await api.put(
			PUT,
			{
				presetId: null,
				presetProvider: null,
				externalSourceConfig: { url: 'https://example.com/list.json' }
			},
			{ params: { id: 'list-1' } }
		);

		expect(status).toBe(200);
		expect(mocks.updateSmartList).toHaveBeenLastCalledWith(
			'list-1',
			expect.objectContaining({ presetId: null, presetProvider: null })
		);
	});
});

describe('Smart list ownership', () => {
	const baseList = {
		id: 'list-1',
		mediaType: 'music',
		listSourceType: 'musicbrainz-new-releases',
		userId: 'test-user-user',
		autoAddBehavior: 'disabled',
		rootFolderId: null,
		externalSourceConfig: { trackLimit: 50 }
	};

	it('lets an owner tune their list but drops protected fields', async () => {
		mocks.getSmartList.mockResolvedValueOnce(baseList);
		mocks.updateSmartList.mockResolvedValueOnce({ id: 'list-1' });

		const { status } = await api.put(
			PUT,
			{
				name: 'Renamed',
				mediaType: 'movie',
				listSourceType: 'playlist',
				userId: 'someone-else',
				filters: { withGenres: [1] },
				sortBy: 'title.asc',
				presetId: 'evil',
				externalSourceConfig: { url: 'https://evil.example', recentShare: 80, songLimit: 5 },
				autoAddLimit: 7,
				enabled: false,
				itemLimit: 150,
				refreshIntervalHours: 12
			},
			{ params: { id: 'list-1' }, auth: 'user' }
		);

		expect(status).toBe(200);
		const [, update] = mocks.updateSmartList.mock.calls.at(-1) ?? [];
		expect(update).toMatchObject({
			name: 'Renamed',
			itemLimit: 150,
			refreshIntervalHours: 12,
			autoAddLimit: 7,
			enabled: false,
			externalSourceConfig: { trackLimit: 50, recentShare: 80, songLimit: 5 }
		});
		expect(update.mediaType).toBeUndefined();
		expect(update.listSourceType).toBeUndefined();
		expect(update.userId).toBeUndefined();
		expect(update.filters).toBeUndefined();
		expect(update.presetId).toBeUndefined();
		expect(update.externalSourceConfig.url).toBeUndefined();
	});

	it('treats another owner’s list as not found', async () => {
		mocks.getSmartList.mockResolvedValueOnce({ ...baseList, userId: 'someone-else' });

		const { status } = await api.put(
			PUT,
			{ name: 'Hijacked' },
			{ params: { id: 'list-1' }, auth: 'user' }
		);

		expect(status).toBe(404);
		expect(mocks.updateSmartList).not.toHaveBeenCalled();
	});

	it('lets an admin assign an owner and refuses to orphan a listening list', async () => {
		mocks.getSmartList.mockResolvedValueOnce({ ...baseList, userId: null });
		mocks.updateSmartList.mockResolvedValueOnce({ id: 'list-1' });

		const assign = await api.put(
			PUT,
			{ userId: 'new-owner' },
			{ params: { id: 'list-1' }, auth: 'admin' }
		);
		expect(assign.status).toBe(200);
		expect(mocks.updateSmartList).toHaveBeenCalledWith(
			'list-1',
			expect.objectContaining({ userId: 'new-owner' })
		);

		mocks.updateSmartList.mockClear();
		mocks.getSmartList.mockResolvedValueOnce({
			...baseList,
			listSourceType: 'user-listening',
			userId: null
		});
		const orphan = await api.put(
			PUT,
			{ name: 'No owner' },
			{ params: { id: 'list-1' }, auth: 'admin' }
		);
		expect(orphan.status).toBe(400);
		expect(orphan.data).toMatchObject({ error: expect.stringMatching(/owner/i) });
		expect(mocks.updateSmartList).not.toHaveBeenCalled();
	});

	it('passes the owner chosen by an admin through list creation', async () => {
		mocks.createSmartList.mockResolvedValueOnce({ id: 'list-2', name: 'For someone' });

		const { status } = await api.post(POST, {
			name: 'For someone',
			mediaType: 'movie',
			filters: {},
			userId: 'owner-2'
		});

		expect(status).toBe(201);
		expect(mocks.createSmartList).toHaveBeenCalledWith(
			expect.objectContaining({ userId: 'owner-2', name: 'For someone' })
		);
	});
});
