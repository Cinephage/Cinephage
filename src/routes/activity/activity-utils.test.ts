import { describe, expect, it } from 'vitest';
import { ACTIVITY_PAGE_SIZE } from './activity-constants.js';
import type { UnifiedActivity } from '#lib/types/activity.js';
import {
	buildActivityApiQueryString,
	createDefaultFilters,
	matchesActivityFilters,
	parseQueueStats,
	upsertActivityInList
} from './activity-utils.js';

function activity(id: string, overrides: Partial<UnifiedActivity> = {}): UnifiedActivity {
	return {
		id,
		activitySource: 'queue',
		mediaType: 'movie',
		mediaId: `movie-${id}`,
		mediaTitle: `Movie ${id}`,
		mediaYear: 2025,
		releaseTitle: `Movie.${id}.2025.1080p.WEB-DL-GRP`,
		quality: null,
		releaseGroup: 'GRP',
		size: null,
		indexerId: null,
		indexerName: null,
		protocol: 'torrent',
		status: 'downloading',
		isUpgrade: false,
		timeline: [],
		startedAt: '2026-11-20T00:00:00.000Z',
		completedAt: null,
		...overrides
	};
}

describe('parseQueueStats', () => {
	it('puts importing rows under Downloading so Total is the sum of the tiles', () => {
		const stats = parseQueueStats({
			totalCount: 5,
			downloadingCount: 2,
			importingCount: 1,
			seedingCount: 1,
			pausedCount: 1,
			failedCount: 4
		} as Parameters<typeof parseQueueStats>[0]);

		expect(stats.downloadingCount).toBe(3);
		expect(stats.totalCount).toBe(stats.downloadingCount + stats.seedingCount + stats.pausedCount);
		expect(stats.failedCount).toBe(4);
	});

	it('reads server card stats, which have no importing count, unchanged', () => {
		const stats = parseQueueStats({
			totalCount: 4,
			downloadingCount: 2,
			seedingCount: 1,
			pausedCount: 1,
			failedCount: 0
		});

		expect(stats).toEqual({
			totalCount: 4,
			downloadingCount: 2,
			seedingCount: 1,
			pausedCount: 1,
			failedCount: 0
		});
	});
});

describe('matchesActivityFilters', () => {
	it('keeps importing rows under the downloading filter on the Active tab', () => {
		const filters = { ...createDefaultFilters(), status: 'downloading' as const };

		expect(matchesActivityFilters(activity('queue-1'), filters, 'active')).toBe(true);
		expect(
			matchesActivityFilters(activity('queue-2', { status: 'importing' }), filters, 'active')
		).toBe(true);
		expect(
			matchesActivityFilters(activity('queue-3', { status: 'seeding' }), filters, 'active')
		).toBe(false);
	});
});

describe('buildActivityApiQueryString', () => {
	it('omits sort/direction when not provided, so a page load without a chosen sort uses the server default', () => {
		const query = buildActivityApiQueryString(createDefaultFilters(), 'history');

		const params = new URLSearchParams(query);
		expect(params.has('sort')).toBe(false);
		expect(params.has('direction')).toBe(false);
	});

	it('includes the chosen sort/direction so a Media-column sort is actually sent to the server', () => {
		// Regression for #729: the client previously never sent sort/direction,
		// so the server paginated on its default time order regardless of the
		// column the user clicked, stranding most rows on the "wrong" page.
		const query = buildActivityApiQueryString(createDefaultFilters(), 'history', {
			limit: 50,
			offset: 100,
			sort: 'media',
			direction: 'asc'
		});

		const params = new URLSearchParams(query);
		expect(params.get('scope')).toBe('history');
		expect(params.get('limit')).toBe('50');
		expect(params.get('offset')).toBe('100');
		expect(params.get('sort')).toBe('media');
		expect(params.get('direction')).toBe('asc');
		expect(params.has('tab')).toBe(false);
	});
});

describe('upsertActivityInList', () => {
	const filters = createDefaultFilters();

	it('adds a new active row and asks for the counts to be re-read', () => {
		const list = [activity('queue-1')];

		const result = upsertActivityInList(list, 1, activity('queue-2'), filters, 'active', true);

		expect(result.activities.map((a) => a.id)).toEqual(['queue-2', 'queue-1']);
		expect(result.total).toBe(2);
		expect(result.needsRefresh).toBe(true);
	});

	it('updates a known row in place without a refresh', () => {
		const list = [activity('queue-1')];

		const result = upsertActivityInList(
			list,
			1,
			activity('queue-1', { status: 'importing' }),
			filters,
			'active'
		);

		expect(result.activities).toBe(list);
		expect(result.activities[0].status).toBe('importing');
		expect(result.total).toBe(1);
		expect(result.needsRefresh).toBe(false);
	});

	it('does not add a download of another page, and asks for a refresh', () => {
		const list = [activity('queue-1')];

		const result = upsertActivityInList(list, 1618, activity('queue-900'), filters, 'active');

		expect(result.activities).toBe(list);
		expect(result.total).toBe(1618);
		expect(result.needsRefresh).toBe(true);
	});

	it('keeps the page at its size when a download is added', () => {
		const list = Array.from({ length: ACTIVITY_PAGE_SIZE }, (_, i) => activity(`queue-${i}`));

		const result = upsertActivityInList(list, 1618, activity('queue-new'), filters, 'active', true);

		expect(result.activities).toHaveLength(ACTIVITY_PAGE_SIZE);
		expect(result.activities[0].id).toBe('queue-new');
		expect(result.total).toBe(1619);
	});

	it('asks for the counts when a row moves to another tile', () => {
		const result = upsertActivityInList(
			[activity('queue-1')],
			1,
			activity('queue-1', { status: 'seeding' }),
			filters,
			'active'
		);

		expect(result.activities[0].status).toBe('seeding');
		expect(result.needsRefresh).toBe(true);
	});

	it('drops a row that leaves the tab and asks for a refresh', () => {
		const list = [activity('queue-1'), activity('queue-2')];

		const result = upsertActivityInList(
			list,
			2,
			activity('queue-1', { status: 'imported' }),
			filters,
			'active'
		);

		expect(result.activities.map((a) => a.id)).toEqual(['queue-2']);
		expect(result.total).toBe(1);
		expect(result.needsRefresh).toBe(true);
	});

	it('ignores a new row that does not belong to the tab', () => {
		const list = [activity('queue-1')];

		const result = upsertActivityInList(
			list,
			1,
			activity('history-1', { activitySource: 'download_history', status: 'failed' }),
			filters,
			'active'
		);

		expect(result.activities).toBe(list);
		expect(result.total).toBe(1);
		expect(result.needsRefresh).toBe(false);
	});

	it('removes history rows the queue row now stands for', () => {
		const list = [
			activity('history-1', { activitySource: 'download_history', queueItemId: 'q-1' }),
			activity('queue-q-1', { queueItemId: 'q-1' })
		];

		const result = upsertActivityInList(
			list,
			2,
			activity('queue-q-1', { queueItemId: 'q-1', status: 'importing' }),
			filters,
			'active'
		);

		expect(result.activities.map((a) => a.id)).toEqual(['queue-q-1']);
		expect(result.total).toBe(1);
		expect(result.needsRefresh).toBe(true);
	});
});

describe('grab reason filter', () => {
	const filters = { ...createDefaultFilters(), grabReason: 'new_episode' as const };

	it('keeps only rows grabbed for that reason', () => {
		expect(
			matchesActivityFilters(activity('a', { grabReason: 'new_episode' }), filters, 'active')
		).toBe(true);
		expect(
			matchesActivityFilters(activity('b', { grabReason: 'missing' }), filters, 'active')
		).toBe(false);
		expect(matchesActivityFilters(activity('c'), filters, 'active')).toBe(false);
	});

	it('is sent to the API', () => {
		expect(buildActivityApiQueryString(filters, 'history')).toContain('grabReason=new_episode');
	});
});
