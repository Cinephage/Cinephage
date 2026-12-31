import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import {
	blocklist,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	pendingReleases,
	seasons,
	series
} from '#lib/server/db/schema.js';
import type { GrabRequest } from '#lib/server/downloads/grab-types.js';
import { TaskExecutionContext } from '#lib/server/tasks/TaskExecutionContext.js';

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

const grab = vi.fn();
vi.mock('#lib/server/downloads/GrabService.js', () => ({ grabService: { grab } }));

const isProtocolUnavailable = vi.fn();
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({ isProtocolUnavailable })
}));
const checkOccupancy = vi.fn();
vi.mock('#lib/server/acquisition/MediaOccupancyService.js', () => ({
	mediaOccupancyService: { check: checkOccupancy }
}));

const { executePendingReleaseTask } = await import('./PendingReleaseTask.js');

const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

const accepted = { success: true, decision: { accepted: true, reason: 'Accepted' } };
const occupied = {
	success: false,
	decision: {
		accepted: false,
		reason: 'Media target is already occupied: movie_already_downloading',
		rejectionType: 'media_occupied'
	}
};

function hold(title: string, score: number, values: Partial<typeof pendingReleases.$inferInsert>) {
	testDb.db
		.insert(pendingReleases)
		.values({
			id: title,
			title,
			score,
			protocol: 'torrent',
			magnetUrl: `magnet:?xt=urn:btih:${title}`,
			addedAt: at(-2),
			processAt: at(-0.1),
			...values
		})
		.run();
}

const statuses = () =>
	Object.fromEntries(
		testDb.db
			.select()
			.from(pendingReleases)
			.all()
			.map((row) => [row.title, row.status])
	);
const blocked = () =>
	testDb.db
		.select()
		.from(blocklist)
		.all()
		.map((row) => [row.title, row.message]);
const asked = () => grab.mock.calls.map(([request]) => (request as GrabRequest).release.title);

describe('PendingReleaseTask', () => {
	afterAll(() => destroyTestDb(testDb));

	beforeEach(() => {
		testDb.sqlite.exec(`
			DELETE FROM pending_releases; DELETE FROM blocklist; DELETE FROM movie_files;
			DELETE FROM episode_files; DELETE FROM episodes; DELETE FROM seasons; DELETE FROM movies; DELETE FROM series;
		`);
		testDb.db
			.insert(movies)
			.values([
				{ id: 'film', tmdbId: 1, title: 'Film', path: 'Film' },
				{ id: 'other', tmdbId: 3, title: 'Other', path: 'Other' },
				{
					id: 'twice',
					tmdbId: 4,
					title: 'Twice',
					path: 'Twice',
					desiredQualities: ['2160p', '1080p']
				}
			])
			.run();
		testDb.db.insert(series).values({ id: 'show', tmdbId: 2, title: 'Show', path: 'Show' }).run();
		grab.mockReset().mockResolvedValue(accepted);
		isProtocolUnavailable.mockReset().mockResolvedValue(false);
		checkOccupancy.mockReset().mockResolvedValue({ occupied: false });
	});

	it('takes the best release and blames none of the others', async () => {
		hold('good', 20, { movieId: 'film' });
		hold('best', 30, { movieId: 'film' });
		hold('fair', 10, { movieId: 'film' });
		hold('elsewhere', 5, { movieId: 'other' });

		const result = await executePendingReleaseTask(null);

		expect(asked()).toEqual(['best', 'elsewhere']);
		expect(statuses()).toEqual({
			best: 'grabbed',
			good: 'superseded',
			fair: 'superseded',
			elsewhere: 'grabbed'
		});
		expect(blocked()).toEqual([]);
		expect(result.itemsGrabbed).toBe(2);
	});

	it('stops when it is cancelled, and is not reported as done', async () => {
		hold('one', 20, { movieId: 'film' });
		hold('two', 10, { movieId: 'other' });
		const cancel = new AbortController();
		grab.mockImplementationOnce(async () => {
			cancel.abort();
			return accepted;
		});

		const run = executePendingReleaseTask(
			new TaskExecutionContext('pendingRelease', 'history-1', cancel.signal)
		);

		await expect(run).rejects.toMatchObject({ name: 'TaskCancelledException' });
		expect(grab).toHaveBeenCalledTimes(1);
	});

	it('takes a better one that came during the wait, not the first that was due', async () => {
		hold('first', 10, { movieId: 'film' });
		hold('better', 20, { movieId: 'film', processAt: at(1) });

		await executePendingReleaseTask(null);

		expect(asked()).toEqual(['better']);
		expect(statuses()).toEqual({ first: 'superseded', better: 'grabbed' });
	});

	it('leaves a worse one alone until its own wait is over', async () => {
		hold('worse', 10, { movieId: 'film', processAt: at(1) });

		await executePendingReleaseTask(null);

		expect(grab).not.toHaveBeenCalled();
		expect(statuses()).toEqual({ worse: 'pending' });
	});

	it('does not blocklist a release because the movie is downloading already', async () => {
		grab.mockResolvedValue(occupied);
		hold('late', 10, { movieId: 'film' });

		await executePendingReleaseTask(null);

		expect(statuses()).toEqual({ late: 'expired' });
		expect(blocked()).toEqual([]);
	});

	it('blocklists what failed with its real error, and stops there for this run', async () => {
		grab.mockResolvedValue({
			success: false,
			decision: { accepted: true, reason: 'Accepted' },
			error: 'Invalid torrent file'
		});
		hold('best', 30, { movieId: 'film' });
		hold('good', 20, { movieId: 'film' });

		await executePendingReleaseTask(null);
		expect(blocked()).toEqual([['best', 'Invalid torrent file']]);
		expect(statuses()).toEqual({ best: 'expired', good: 'pending' });

		grab.mockResolvedValue(accepted);
		await executePendingReleaseTask(null);
		expect(statuses()).toEqual({ best: 'expired', good: 'grabbed' });
	});

	it('goes on waiting while the download client is away', async () => {
		grab.mockResolvedValue({
			success: false,
			decision: { accepted: true, reason: 'Accepted' },
			error: 'connect ECONNREFUSED'
		});
		isProtocolUnavailable.mockResolvedValueOnce(false).mockResolvedValue(true);
		hold('best', 30, { movieId: 'film' });
		hold('good', 20, { movieId: 'film' });

		await executePendingReleaseTask(null);
		await executePendingReleaseTask(null);
		expect(asked()).toEqual(['best']);
		expect(blocked()).toEqual([]);
		expect(statuses()).toEqual({ best: 'pending', good: 'pending' });

		grab.mockResolvedValue(accepted);
		isProtocolUnavailable.mockResolvedValue(false);
		await executePendingReleaseTask(null);
		expect(statuses()).toEqual({ best: 'grabbed', good: 'superseded' });
	});

	it('takes the next best one when only the client of the best is away', async () => {
		isProtocolUnavailable.mockImplementation(async (protocol) => protocol === 'usenet');
		hold('best', 30, { movieId: 'film', protocol: 'usenet' });
		hold('good', 20, { movieId: 'film' });

		await executePendingReleaseTask(null);

		expect(asked()).toEqual(['good']);
		expect(blocked()).toEqual([]);
	});

	it('lets a release replace a file that was there before the wait', async () => {
		testDb.db
			.insert(movieFiles)
			.values({ movieId: 'film', relativePath: 'old.mkv', dateAdded: at(-500) })
			.run();
		hold('upgrade', 30, { movieId: 'film' });

		await executePendingReleaseTask(null);

		expect(grab.mock.calls[0][0].options).toMatchObject({ isUpgrade: true, skipDelay: true });
		expect(grab.mock.calls[0][0].release.tmdbId).toBe(1);
		expect(statuses()).toEqual({ upgrade: 'grabbed' });
	});

	it("passes the tracker's seeding rule on", async () => {
		hold('private', 10, { movieId: 'film', minimumRatio: 1.5, minimumSeedTime: 4320 });
		hold('public', 10, { movieId: 'other' });

		await executePendingReleaseTask(null);

		const releases = grab.mock.calls.map(([request]) => (request as GrabRequest).release);
		expect(releases.find(({ title }) => title === 'private')).toMatchObject({
			minimumRatio: 1.5,
			minimumSeedTime: 4320
		});
		expect(releases.find(({ title }) => title === 'public')?.minimumRatio).toBeUndefined();
	});

	it('gives up when the movie got its file during the wait', async () => {
		testDb.db
			.insert(movieFiles)
			.values({ movieId: 'film', relativePath: 'chosen.mkv', dateAdded: at(-1) })
			.run();
		hold('held', 30, { movieId: 'film' });

		await executePendingReleaseTask(null);

		expect(grab).not.toHaveBeenCalled();
		expect(statuses()).toEqual({ held: 'expired' });
	});

	it('treats each wanted quality of a movie on its own', async () => {
		testDb.db
			.insert(movieFiles)
			.values({
				movieId: 'twice',
				relativePath: '2160p.mkv',
				quality: { resolution: '2160p' },
				dateAdded: at(-1)
			})
			.run();
		hold('uhd', 50, { movieId: 'twice', quality: { resolution: '2160p' }, processAt: at(1) });
		hold('hd', 20, { movieId: 'twice', quality: { resolution: '1080p' } });

		await executePendingReleaseTask(null);

		expect(asked()).toEqual(['hd']);
		expect(statuses()).toEqual({ uhd: 'pending', hd: 'grabbed' });
	});

	it('keeps what waits for other episodes', async () => {
		hold('one', 10, { seriesId: 'show', episodeIds: ['e1'] });
		hold('two', 5, { seriesId: 'show', episodeIds: ['e2'], processAt: at(1) });
		hold('pack', 8, { seriesId: 'show', episodeIds: ['e1', 'e2', 'e3'], processAt: at(1) });

		await executePendingReleaseTask(null);

		expect(grab.mock.calls[0][0].target).toEqual({
			type: 'episode',
			episodeId: 'e1',
			seriesId: 'show'
		});
		expect(statuses()).toEqual({ one: 'grabbed', two: 'pending', pack: 'pending' });
	});

	it('takes a pack over the single episodes it brings', async () => {
		hold('one', 10, { seriesId: 'show', episodeIds: ['e1'] });
		hold('two', 5, { seriesId: 'show', episodeIds: ['e2'], processAt: at(1) });
		hold('pack', 40, { seriesId: 'show', episodeIds: ['e1', 'e2'], processAt: at(1) });

		await executePendingReleaseTask(null);

		expect(asked()).toEqual(['pack']);
		expect(statuses()).toEqual({ one: 'superseded', two: 'superseded', pack: 'grabbed' });
	});

	it('does not take a single episode in the place of the pack that is due', async () => {
		hold('pack', 10, { seriesId: 'show', episodeIds: ['e1', 'e2'] });
		hold('one', 40, { seriesId: 'show', episodeIds: ['e1'], processAt: at(1) });

		await executePendingReleaseTask(null);

		expect(asked()).toEqual(['pack']);
	});

	it('keeps a pack while one of its episodes is being downloaded', async () => {
		checkOccupancy.mockResolvedValue({ occupied: true });
		hold('pack', 10, { seriesId: 'show', episodeIds: ['e1', 'e2'] });

		await executePendingReleaseTask(null);
		expect(grab).not.toHaveBeenCalled();
		expect(statuses()).toEqual({ pack: 'pending' });

		checkOccupancy.mockResolvedValue({ occupied: false });
		await executePendingReleaseTask(null);
		expect(statuses()).toEqual({ pack: 'grabbed' });
	});

	it('gives up on episodes that all got a file during the wait', async () => {
		testDb.db
			.insert(episodeFiles)
			.values([
				{
					seriesId: 'show',
					seasonNumber: 1,
					episodeIds: ['e1'],
					relativePath: 'e1.mkv',
					dateAdded: at(-1)
				},
				{
					seriesId: 'show',
					seasonNumber: 1,
					episodeIds: ['e2'],
					relativePath: 'e2.mkv',
					dateAdded: at(-900)
				}
			])
			.run();
		hold('one', 10, { seriesId: 'show', episodeIds: ['e1'] });
		hold('both', 8, { seriesId: 'show', episodeIds: ['e1', 'e2'] });

		await executePendingReleaseTask(null);

		expect(asked()).toEqual(['both']);
		expect(grab.mock.calls[0][0].options.isUpgrade).toBe(true);
		expect(statuses()).toEqual({ one: 'expired', both: 'grabbed' });
	});

	describe('when monitoring was switched off during the wait', () => {
		function seedEpisodes(seasonMonitored: boolean, monitored: Record<string, boolean>) {
			testDb.db
				.insert(seasons)
				.values({ id: 's1', seriesId: 'show', seasonNumber: 1, monitored: seasonMonitored })
				.run();
			Object.entries(monitored).forEach(([id, isMonitored], index) => {
				testDb.db
					.insert(episodes)
					.values({
						id,
						seriesId: 'show',
						seasonId: 's1',
						seasonNumber: 1,
						episodeNumber: index + 1,
						monitored: isMonitored
					})
					.run();
			});
		}

		it('gives up on a movie', async () => {
			testDb.db.update(movies).set({ monitored: false }).run();
			hold('film release', 10, { movieId: 'film' });

			await executePendingReleaseTask(null);

			expect(grab).not.toHaveBeenCalled();
			expect(statuses()).toEqual({ 'film release': 'expired' });
		});

		it('gives up on a series, and blames no release for it', async () => {
			testDb.db.update(series).set({ monitored: false }).run();
			seedEpisodes(true, { e1: true });
			hold('one', 10, { seriesId: 'show', episodeIds: ['e1'] });

			await executePendingReleaseTask(null);

			expect(grab).not.toHaveBeenCalled();
			expect(statuses()).toEqual({ one: 'expired' });
			expect(blocked()).toEqual([]);
		});

		it('gives up on a season', async () => {
			seedEpisodes(false, { e1: true, e2: true });
			hold('pack', 10, { seriesId: 'show', episodeIds: ['e1', 'e2'] });

			await executePendingReleaseTask(null);

			expect(grab).not.toHaveBeenCalled();
			expect(statuses()).toEqual({ pack: 'expired' });
		});

		it('gives up on an episode, but takes a pack that brings a monitored one', async () => {
			seedEpisodes(true, { e1: false, e2: true });
			hold('one', 10, { seriesId: 'show', episodeIds: ['e1'] });
			hold('pack', 8, { seriesId: 'show', episodeIds: ['e1', 'e2'] });

			await executePendingReleaseTask(null);

			expect(asked()).toEqual(['pack']);
			expect(statuses()).toEqual({ one: 'expired', pack: 'grabbed' });
		});
	});
});
