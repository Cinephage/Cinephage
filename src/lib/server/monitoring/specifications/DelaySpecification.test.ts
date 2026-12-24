import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { delayProfiles, movies, pendingReleases, series } from '#lib/server/db/schema.js';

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

const { coversTarget, delayProfileService, sharesTarget } = await import('./DelaySpecification.js');

const MINUTE = 60_000;
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
const rows = () => testDb.db.select().from(pendingReleases).all();

function movie(id: string) {
	return { movieId: id, seriesId: null, episodeIds: null };
}
function episodes(...ids: string[]) {
	return { movieId: null, seriesId: 'show', episodeIds: ids };
}

describe('pending releases', () => {
	afterAll(() => destroyTestDb(testDb));

	beforeEach(() => {
		testDb.sqlite.exec(
			'DELETE FROM pending_releases; DELETE FROM delay_profiles; DELETE FROM movies; DELETE FROM series;'
		);
		testDb.db.insert(movies).values({ id: 'film', tmdbId: 1, title: 'Film', path: 'Film' }).run();
		testDb.db.insert(series).values({ id: 'show', tmdbId: 2, title: 'Show', path: 'Show' }).run();
	});

	it('counts the delay from the publish date', async () => {
		testDb.db
			.insert(delayProfiles)
			.values({ name: 'Two hours', torrentDelay: 120, usenetDelay: 120 })
			.run();
		const release = { title: 'Film', score: 10, protocol: 'torrent' as const };

		const fresh = await delayProfileService.calculateDelay(
			{ ...release, publishDate: inMinutes(-30) },
			{ movieId: 'film' }
		);
		expect(fresh).toMatchObject({ shouldDelay: true, delayMinutes: 90 });

		const old = await delayProfileService.calculateDelay(
			{ ...release, publishDate: new Date('2006-10-24') },
			{ movieId: 'film' }
		);
		expect(old.shouldDelay).toBe(false);
	});

	it('keeps the place of a release that is found again', async () => {
		const release = {
			title: 'Film.1080p',
			score: 10,
			protocol: 'torrent' as const,
			infoHash: 'ABC'
		};
		const first = await delayProfileService.addToPending(
			{ ...release, downloadUrl: 'https://indexer.test/1?token=old' },
			{ movieId: 'film', processAt: inMinutes(5) }
		);
		const due = rows()[0].processAt;
		const again = await delayProfileService.addToPending(
			{ ...release, infoHash: 'abc', downloadUrl: 'https://indexer.test/1?token=new' },
			{ movieId: 'film', processAt: inMinutes(120) }
		);

		expect(again).toBe(first);
		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toMatchObject({
			processAt: due,
			downloadUrl: 'https://indexer.test/1?token=new'
		});
	});

	it("keeps the tracker's seeding rule, also when a later search does not repeat it", async () => {
		const release = { title: 'Film.1080p', score: 10, protocol: 'torrent' as const };
		const options = { movieId: 'film', processAt: inMinutes(5) };
		await delayProfileService.addToPending(
			{ ...release, minimumRatio: 1.5, minimumSeedTime: 4320 },
			options
		);
		await delayProfileService.addToPending(release, options);

		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toMatchObject({ minimumRatio: 1.5, minimumSeedTime: 4320 });
	});

	it('lets every release wait, whatever its score', async () => {
		for (const [title, score] of [
			['Show.S01E01', 10],
			['Show.S01E02', 20]
		] as const) {
			await delayProfileService.addToPending(
				{ title, score, protocol: 'torrent' },
				{ seriesId: 'show', episodeIds: [title], processAt: inMinutes(5) }
			);
		}
		// A better release for another episode says nothing about this one.
		expect(rows().map((row) => row.status)).toEqual(['pending', 'pending']);
	});

	it('finds what waits for the same movie or episodes, best first', async () => {
		const add = (title: string, score: number, episodeIds: string[]) =>
			delayProfileService.addToPending(
				{ title, score, protocol: 'torrent' },
				{ seriesId: 'show', episodeIds, processAt: inMinutes(5) }
			);
		await add('one', 10, ['e1']);
		await add('pack', 30, ['e1', 'e2']);
		await add('two', 20, ['e2']);

		const found = await delayProfileService.getPendingForTarget(episodes('e1'));
		expect(found.map((row) => row.title)).toEqual(['pack', 'one']);
	});

	it('keeps a release whose delay is longer than the clean-up age', async () => {
		const longAgo = new Date(Date.now() - 100 * 60 * MINUTE).toISOString();
		const base = { movieId: 'film', score: 1, protocol: 'torrent', addedAt: longAgo };
		testDb.db
			.insert(pendingReleases)
			.values([
				{ ...base, title: 'waits a week', processAt: inMinutes(60).toISOString() },
				{ ...base, title: 'never processed', processAt: longAgo },
				{ ...base, title: 'done', processAt: longAgo, status: 'grabbed' }
			])
			.run();

		await delayProfileService.cleanupOldReleases(72);

		expect(rows().map((row) => [row.title, row.status])).toEqual([['waits a week', 'pending']]);
	});
});

describe('release targets', () => {
	it('tells which releases compete', () => {
		expect(sharesTarget(movie('a'), movie('a'))).toBe(true);
		expect(sharesTarget(movie('a'), movie('b'))).toBe(false);
		expect(sharesTarget(movie('a'), episodes('e1'))).toBe(false);
		expect(sharesTarget(episodes('e1'), episodes('e1', 'e2'))).toBe(true);
		expect(sharesTarget(episodes('e1'), episodes('e2'))).toBe(false);
		expect(sharesTarget(episodes(), episodes('e2'))).toBe(true);
	});

	it('tells whether one brings all of the other', () => {
		expect(coversTarget(episodes('e1', 'e2'), episodes('e1'))).toBe(true);
		expect(coversTarget(episodes('e1'), episodes('e1', 'e2'))).toBe(false);
		expect(coversTarget(episodes(), episodes('e1'))).toBe(true);
		expect(coversTarget(episodes('e1'), episodes())).toBe(false);
		expect(coversTarget(movie('a'), movie('a'))).toBe(true);
	});
});
