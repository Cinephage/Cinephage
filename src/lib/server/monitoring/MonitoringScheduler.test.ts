import { afterAll, describe, it, expect, beforeEach, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper';
import { taskHistory } from '#lib/server/db/schema.js';
import type { MonitoringSettings } from './MonitoringScheduler';

// getStatus reads task settings from the database: give the scheduler its own
// in-memory database instead of whatever data/cinephage.db holds.
const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

afterAll(() => destroyTestDb(testDb));

const { executeMissingContentTaskMock, executeUpgradeMonitorTaskMock, executeCutoffUnmetTaskMock } =
	vi.hoisted(() => ({
		executeMissingContentTaskMock: vi.fn(),
		executeUpgradeMonitorTaskMock: vi.fn(),
		executeCutoffUnmetTaskMock: vi.fn()
	}));

vi.mock('./tasks/MissingContentTask.js', () => ({
	executeMissingContentTask: executeMissingContentTaskMock
}));

vi.mock('./tasks/UpgradeMonitorTask.js', () => ({
	executeUpgradeMonitorTask: executeUpgradeMonitorTaskMock
}));

vi.mock('./tasks/CutoffUnmetTask.js', () => ({
	executeCutoffUnmetTask: executeCutoffUnmetTaskMock
}));

const { getMonitoringScheduler, resetMonitoringScheduler } =
	await import('./MonitoringScheduler.js');
const { getScheduledTasks } = await import('#lib/server/tasks/UnifiedTaskRegistry.js');
const { taskSettingsService } = await import('#lib/server/tasks/TaskSettingsService.js');

const settings: MonitoringSettings = {
	missingSearchIntervalHours: 6,
	upgradeSearchIntervalHours: 18,
	newEpisodeCheckIntervalHours: 1,
	cutoffUnmetSearchIntervalHours: 9,
	autoReplaceEnabled: true,
	searchOnMonitorEnabled: true,
	musicSearchEnabled: true,
	missingSubtitlesIntervalHours: 6,
	subtitleUpgradeIntervalHours: 24,
	subtitleSearchOnImportEnabled: true,
	subtitleSearchTrigger: 'immediate',
	stalledDownloadTimeoutMinutes: 60,
	stalledDownloadProgressTimeoutMinutes: 20160,
	stalledDownloadProgressThreshold: 0,
	stalledDownloadBlocklistHours: 72,
	deadTorrentEnabled: true,
	deadTorrentGraceMinutes: 60,
	deadTorrentMetadataMinutes: 60,
	deadTorrentNoProgressMinutes: 360,
	deadTorrentStrikes: 3,
	deadTorrentPrivateAction: 'warn',
	importRecoveryEnabled: false
};

const baseResult = {
	itemsProcessed: 0,
	itemsGrabbed: 0,
	errors: 0,
	executedAt: new Date('2026-02-20T00:00:00.000Z')
};

beforeEach(async () => {
	await resetMonitoringScheduler();
	vi.clearAllMocks();

	executeMissingContentTaskMock.mockResolvedValue({ taskType: 'missing', ...baseResult });
	executeUpgradeMonitorTaskMock.mockResolvedValue({ taskType: 'upgrade', ...baseResult });
	executeCutoffUnmetTaskMock.mockResolvedValue({ taskType: 'cutoff_unmet', ...baseResult });
});

describe('MonitoringScheduler cooldown propagation', () => {
	it('passes task interval as cooldown for automatic search tasks', async () => {
		const scheduler = getMonitoringScheduler();
		vi.spyOn(scheduler, 'getSettings').mockResolvedValue(settings);
		// @ts-expect-error accessing private method for testing
		const runTask = scheduler.runTask.bind(scheduler);

		await runTask('missing', null, 'automatic');
		await runTask('upgrade', null, 'automatic');
		await runTask('cutoffUnmet', null, 'automatic');

		expect(executeMissingContentTaskMock).toHaveBeenCalledWith(null, {
			ignoreCooldown: false,
			cooldownHours: settings.missingSearchIntervalHours,
			musicSearchEnabled: true
		});
		expect(executeUpgradeMonitorTaskMock).toHaveBeenCalledWith(null, {
			ignoreCooldown: false,
			cooldownHours: settings.upgradeSearchIntervalHours
		});
		expect(executeCutoffUnmetTaskMock).toHaveBeenCalledWith(null, {
			ignoreCooldown: false,
			cooldownHours: settings.cutoffUnmetSearchIntervalHours
		});
	});

	it('bypasses cooldown for manual runs while preserving interval-derived cooldownHours', async () => {
		const scheduler = getMonitoringScheduler();
		vi.spyOn(scheduler, 'getSettings').mockResolvedValue(settings);
		// @ts-expect-error accessing private method for testing
		const runTask = scheduler.runTask.bind(scheduler);

		await runTask('missing', null, 'manual');
		await runTask('upgrade', null, 'manual');
		await runTask('cutoffUnmet', null, 'manual');

		expect(executeMissingContentTaskMock).toHaveBeenCalledWith(null, {
			ignoreCooldown: true,
			cooldownHours: settings.missingSearchIntervalHours,
			musicSearchEnabled: true
		});
		expect(executeUpgradeMonitorTaskMock).toHaveBeenCalledWith(null, {
			ignoreCooldown: true,
			cooldownHours: settings.upgradeSearchIntervalHours
		});
		expect(executeCutoffUnmetTaskMock).toHaveBeenCalledWith(null, {
			ignoreCooldown: true,
			cooldownHours: settings.cutoffUnmetSearchIntervalHours
		});
	});
});

describe('MonitoringScheduler task history', () => {
	it('keeps the task-specific counts of a result', async () => {
		const scheduler = getMonitoringScheduler();
		vi.spyOn(scheduler, 'getSettings').mockResolvedValue(settings);
		executeMissingContentTaskMock.mockResolvedValue({
			taskType: 'missing',
			...baseResult,
			details: { episodesAdded: 3, catchUpEpisodes: 2 }
		});

		await scheduler.runMissingContentSearch();

		const [entry] = testDb.db.select().from(taskHistory).all();
		expect(entry).toMatchObject({
			status: 'completed',
			results: { itemsProcessed: 0, episodesAdded: 3, catchUpEpisodes: 2 }
		});
	});
});

describe('MonitoringScheduler.getStatus', () => {
	it('reports a defined status for every task, including hyphenated ids', async () => {
		const scheduler = getMonitoringScheduler();
		vi.spyOn(scheduler, 'getSettings').mockResolvedValue(settings);

		const status = await scheduler.getStatus();

		// Regression guard: the returned object's keys must exactly match the
		// UnifiedTaskRegistry ids used everywhere else (taskIntervals,
		// lastRunTimes, the runTask switch). A camelCase key here (e.g.
		// libraryReconcile instead of 'library-reconcile') type-checks fine on
		// its own but makes /api/tasks's `monitoringStatus.tasks[def.id]` lookup
		// silently return undefined at runtime, showing "Never"/"-" in the UI
		// even though the task is actually running on schedule.
		expect(status.tasks['library-reconcile']).toBeDefined();
		expect(status.tasks['metadata-refresh']).toBeDefined();
		expect(status.tasks['generate-trickplay']).toBeDefined();
		for (const [taskType, taskStatus] of Object.entries(status.tasks)) {
			expect(taskStatus, `status.tasks['${taskType}'] should be defined`).toBeDefined();
			expect(typeof taskStatus.intervalHours).toBe('number');
		}
	});
});

describe('MonitoringScheduler and the task registry', () => {
	it('runs every task the registry lists as scheduled, at the interval it gives', async () => {
		const scheduler = getMonitoringScheduler();
		vi.spyOn(scheduler, 'getSettings').mockResolvedValue(settings);

		const { tasks } = await scheduler.getStatus();
		const planned = Object.fromEntries(
			Object.entries(tasks).map(([id, status]) => [id, status.intervalHours])
		);
		expect(Object.keys(planned).sort()).toEqual(
			getScheduledTasks()
				.map((task) => task.id)
				.sort()
		);
		expect(planned['series-airtime-backfill']).toBe(24);
	});

	it('plans them all when it starts, and remembers when each one last ran', async () => {
		const ids = getScheduledTasks()
			.map((task) => task.id)
			.sort();
		for (const id of ids) await taskSettingsService.recordTaskRun(id);

		const scheduler = getMonitoringScheduler();
		await scheduler.initialize();
		try {
			const { taskIntervals, lastRunTimes } = scheduler as unknown as {
				taskIntervals: Map<string, number>;
				lastRunTimes: Map<string, Date>;
			};
			expect([...taskIntervals.keys()].sort()).toEqual(ids);
			// A task missing here would run again after every restart.
			expect([...lastRunTimes.keys()].sort()).toEqual(ids);
		} finally {
			await scheduler.stop();
		}
	});
});

describe('MonitoringScheduler.syncTaskInterval', () => {
	it('updates the live interval map for scheduled tasks and clamps to the floor', () => {
		const scheduler = getMonitoringScheduler();
		const intervals = (scheduler as unknown as { taskIntervals: Map<string, number> })
			.taskIntervals;
		intervals.set('generate-trickplay', 24);

		scheduler.syncTaskInterval('generate-trickplay', 6);
		expect(intervals.get('generate-trickplay')).toBe(6);

		scheduler.syncTaskInterval('generate-trickplay', 0.1);
		expect(intervals.get('generate-trickplay')).toBe(0.25);

		scheduler.syncTaskInterval('not-a-task', 5);
		expect(intervals.has('not-a-task')).toBe(false);
	});
});
