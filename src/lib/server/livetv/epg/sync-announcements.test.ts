import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper';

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

const service = vi.hoisted(() => ({ syncAll: vi.fn(), syncAccount: vi.fn() }));
vi.mock('./EpgService.js', () => ({
	getEpgService: () => service,
	EPG_SYNC_CANCELLED_MESSAGE: 'cancelled'
}));

import { liveTvEvents } from '../LiveTvEvents.js';
import { getEpgScheduler } from './EpgScheduler';
import { getEpgSyncState } from './EpgSyncState';
import { queueAccountEpgSync } from './trigger';
import { POST } from '../../../../routes/api/livetv/epg/sync/+server';

/** Whether a sync was still shown as running each time one was said to be over. */
let runningAtEnd: boolean[];
const onEnd = () => {
	const { syncingAll, syncingAccountIds } = getEpgSyncState().getSnapshot();
	runningAtEnd.push(
		syncingAll || syncingAccountIds.length > 0 || getEpgScheduler().getStatus().isSyncing
	);
};

const startFromPage = (query: string) =>
	POST({ url: new URL(`http://localhost/api/livetv/epg/sync${query}`) } as never);

beforeEach(() => {
	runningAtEnd = [];
	liveTvEvents.onEpgSyncCompleted(onEnd);
	liveTvEvents.onEpgSyncFailed(onEnd);
});

afterEach(() => {
	liveTvEvents.offEpgSyncCompleted(onEnd);
	liveTvEvents.offEpgSyncFailed(onEnd);
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('the end of a guide sync', () => {
	const starts: Array<[string, () => unknown]> = [
		['the schedule', () => getEpgScheduler().triggerSync()],
		['the page', () => startFromPage('')],
		['the page, for one account', () => startFromPage('?accountId=a')],
		['a change of an account', () => queueAccountEpgSync('a', 'test')]
	];

	it.each(starts)('is told when nothing runs anymore, started by %s', async (_who, start) => {
		service.syncAll.mockResolvedValue([]);
		service.syncAccount.mockResolvedValue({ success: true });
		await start();
		await vi.waitFor(() => expect(runningAtEnd).toEqual([false]));
	});

	it.each(starts)('is told after a failure too, started by %s', async (_who, start) => {
		service.syncAll.mockRejectedValue(new Error('no'));
		service.syncAccount.mockRejectedValue(new Error('no'));
		await start();
		await vi.waitFor(() => expect(runningAtEnd).toEqual([false]));
	});
});
