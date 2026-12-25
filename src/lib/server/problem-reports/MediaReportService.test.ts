import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper';
import { createTestUser } from '../../../test/fixtures/auth.js';
import { movies, requestNotifications, series, user } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const publishReportEvent = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/notifications/core/app-events.js', () => ({
	publishReportEvent,
	publishRequestEvent: vi.fn()
}));

const { mediaReportService } = await import('./MediaReportService.js');

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	clearTestDb(testDb);
	publishReportEvent.mockReset();
	testDb.db.delete(user).run();
	testDb.db
		.insert(user)
		.values([
			createTestUser({ id: 'admin', username: 'admin', email: 'a@test.local', role: 'admin' }),
			createTestUser({ id: 'viewer', username: 'viewer', email: 'v@test.local', role: 'user' }),
			createTestUser({ id: 'other', username: 'other', email: 'o@test.local', role: 'user' })
		])
		.run();
	testDb.db
		.insert(movies)
		.values({ id: 'm1', tmdbId: 1, title: 'Arrival', year: 2016, path: 'Arrival' })
		.run();
	testDb.db.insert(series).values({ id: 's1', tmdbId: 2, title: 'Dark', path: 'Dark' }).run();
});

const feedOf = (userId: string) =>
	testDb.db
		.select()
		.from(requestNotifications)
		.all()
		.filter((row) => row.userId === userId)
		.map(({ event, payload }) => ({ event, payload }));

describe('MediaReportService', () => {
	it('tells the admins about a report, and its author about the answer', async () => {
		const report = await mediaReportService.create(
			{ mediaType: 'movie', mediaId: 'm1', kind: 'audio', message: ' French is late ' },
			'viewer'
		);
		expect(report).toMatchObject({ title: 'Arrival', status: 'open', message: 'French is late' });
		expect(feedOf('admin')).toEqual([
			{
				event: 'report_opened',
				payload: { title: 'Arrival', mediaType: 'movie', reason: 'French is late' }
			}
		]);
		expect(publishReportEvent).toHaveBeenLastCalledWith('report_opened', report, ['admin']);

		await mediaReportService.close(report.id, 'resolved', 'Replaced', 'admin');

		expect(feedOf('viewer')).toEqual([
			{
				event: 'report_resolved',
				payload: { title: 'Arrival', mediaType: 'movie', reason: 'Replaced' }
			}
		]);
		expect(publishReportEvent.mock.lastCall).toMatchObject(['report_closed', {}, ['viewer']]);
		expect(mediaReportService.list({ open: true })).toEqual([]);
		expect(mediaReportService.list({ open: false })).toMatchObject([
			{ status: 'resolved', answer: 'Replaced' }
		]);
		await expect(mediaReportService.close(report.id, 'dismissed', null, 'admin')).rejects.toThrow(
			/already closed/
		);
	});

	it('takes one open report per problem and person', async () => {
		const problem = {
			mediaType: 'series' as const,
			mediaId: 's1',
			seasonNumber: 1,
			episodeNumber: 2,
			kind: 'subtitles' as const
		};
		await mediaReportService.create(problem, 'viewer');

		await expect(mediaReportService.create(problem, 'viewer')).rejects.toThrow(/already reported/);
		await mediaReportService.create({ ...problem, episodeNumber: 3 }, 'viewer');
		await mediaReportService.create(problem, 'other');
		expect(mediaReportService.countOpen()).toBe(3);
		expect(mediaReportService.countOpen('viewer')).toBe(2);
	});

	it('keeps only what applies to the title', async () => {
		const movie = await mediaReportService.create(
			{ mediaType: 'movie', mediaId: 'm1', kind: 'video', seasonNumber: 1, episodeNumber: 1 },
			'viewer'
		);
		expect(movie).toMatchObject({ seasonNumber: null, episodeNumber: null });
		await expect(
			mediaReportService.create({ mediaType: 'movie', mediaId: 'gone', kind: 'video' }, 'viewer')
		).rejects.toThrow(/not found/i);
	});

	it('lets only its author or an admin take it away', async () => {
		const own = await mediaReportService.create(
			{ mediaType: 'movie', mediaId: 'm1', kind: 'other' },
			'viewer'
		);

		expect(() => mediaReportService.remove(own.id, 'other', false)).toThrow(/not found/i);
		expect(mediaReportService.list({ open: true, userId: 'other' })).toEqual([]);
		mediaReportService.remove(own.id, 'viewer', false);
		expect(mediaReportService.countOpen()).toBe(0);
	});
});
