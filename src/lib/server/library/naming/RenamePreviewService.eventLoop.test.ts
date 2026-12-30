/**
 * A preview of the whole library must not keep requests and streams waiting.
 * The clock is a variable that the (stubbed) work moves, and other work is
 * counted in turns of the event loop, so nothing here depends on real time.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../../test/db-helper';
import { longestRunWithinOneTurn, startTurnCounter } from '../../../../test/event-loop';
import {
	createEpisode,
	createEpisodeFile,
	createMovie,
	createMovieFile,
	createSeries
} from '../../../../test/fixtures/index.js';
import { EVENT_LOOP_BUDGET_MS } from '#lib/server/utils/event-loop.js';
import { episodeFiles, episodes, movieFiles, movies, series } from '#lib/server/db/schema.js';
import type { RenamePreviewItem, RenameStreamEvent } from '#lib/library/naming/types.js';
import { RenamePreviewService } from './RenamePreviewService';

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

vi.mock('#lib/server/notifications/mediabrowser/index.js', () => ({
	getMediaBrowserNotifier: () => ({ queueUpdate: vi.fn() }),
	getMediaBrowserManager: () => ({ deleteMediaItemByTmdb: vi.fn() })
}));

type Builders = {
	buildMoviePreviewItem(movie: { id: string }, file: { id: string }): RenamePreviewItem;
	buildEpisodePreviewItem(show: { id: string }, file: { id: string }): RenamePreviewItem;
};

const MOVIES = 1_000;
const SHOWS = 125;
const FILES_PER_SHOW = 60;

/** Insert in slices: SQLite limits the parameters of one statement. */
function insertAll(table: SQLiteTable, rows: object[]): void {
	for (let i = 0; i < rows.length; i += 200) {
		testDb.db
			.insert(table)
			.values(rows.slice(i, i + 200))
			.run();
	}
}

const range = <T>(length: number, make: (i: number) => T): T[] =>
	Array.from({ length }, (_, i) => make(i));

let clock = 0;

beforeEach(() => {
	clearTestDb(testDb);
	clock = 0;
	vi.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => destroyTestDb(testDb));

describe('whole-library preview and the event loop', () => {
	/** Every file costs 1 ms; records in which turn of the event loop it was handled. */
	function stubOneMillisecondPerFile(onFile: () => void) {
		const build =
			(mediaType: 'movie' | 'episode') => (media: { id: string }, file: { id: string }) => {
				clock += 1;
				onFile();
				return {
					fileId: file.id,
					mediaType,
					mediaId: media.id,
					currentParentPath: 'a',
					newParentPath: 'a',
					currentRelativePath: 'a',
					newRelativePath: 'a'
				} as RenamePreviewItem;
			};
		const proto = RenamePreviewService.prototype as unknown as Builders;
		vi.spyOn(proto, 'buildMoviePreviewItem').mockImplementation(build('movie'));
		vi.spyOn(proto, 'buildEpisodePreviewItem').mockImplementation(build('episode'));
	}

	function seedLargeLibrary() {
		insertAll(
			movies,
			range(MOVIES, (i) => createMovie({ id: `m${i}`, tmdbId: i + 1 }))
		);
		insertAll(
			movieFiles,
			range(MOVIES, (i) => createMovieFile({ id: `mf${i}`, movieId: `m${i}` }))
		);
		insertAll(
			series,
			range(SHOWS, (i) => createSeries({ id: `s${i}`, tmdbId: i + 1 }))
		);
		insertAll(
			episodeFiles,
			range(SHOWS * FILES_PER_SHOW, (i) =>
				createEpisodeFile({ id: `ef${i}`, seriesId: `s${i % SHOWS}`, relativePath: `${i}.mkv` })
			)
		);
	}

	const previews = [
		['previewAllMovies', MOVIES],
		['previewAllEpisodes', SHOWS * FILES_PER_SHOW]
	] as const;

	it.each(previews)('%s never works past the budget without a turn', async (method, files) => {
		seedLargeLibrary();
		const turnOfFile: number[] = [];
		const counter = startTurnCounter();
		stubOneMillisecondPerFile(() => turnOfFile.push(counter.turns));

		await new RenamePreviewService()[method]();
		counter.stop();

		expect(turnOfFile).toHaveLength(files);
		expect(longestRunWithinOneTurn(turnOfFile)).toBeLessThanOrEqual(EVENT_LOOP_BUDGET_MS);
	});

	it.each(previews)('%s lets a request of many steps through', async (method) => {
		seedLargeLibrary();
		let filesDone = 0;
		stubOneMillisecondPerFile(() => filesDone++);

		const preview = new RenamePreviewService()[method]();
		// A request takes a dozen turns or more: body, session, queries, response.
		const steps = 15;
		for (let i = 0; i < steps; i++) await new Promise((resolve) => setImmediate(resolve));
		const filesBeforeAnswer = filesDone;
		await preview;

		expect(filesBeforeAnswer).toBeLessThanOrEqual((steps + 1) * EVENT_LOOP_BUDGET_MS);
	});

	it('yields between series that have no files', async () => {
		insertAll(
			series,
			range(300, (i) => createSeries({ id: `s${i}`, tmdbId: i + 1 }))
		);
		const turnOfShow: number[] = [];
		const counter = startTurnCounter();
		const proto = RenamePreviewService.prototype as unknown as {
			loadSeasonYears(id: string): Promise<Map<number, number>>;
		};
		vi.spyOn(proto, 'loadSeasonYears').mockImplementation(async () => {
			clock += 1;
			turnOfShow.push(counter.turns);
			return new Map();
		});

		await new RenamePreviewService().previewAllEpisodes();
		counter.stop();

		expect(turnOfShow).toHaveLength(300);
		expect(longestRunWithinOneTurn(turnOfShow)).toBeLessThanOrEqual(EVENT_LOOP_BUDGET_MS);
	});
});

describe('whole-library preview results', () => {
	/**
	 * Two shows whose files were imported alternately, and not in path order. The
	 * shows are not in the order of their ids either.
	 */
	function seedSmallLibrary(count: number) {
		insertAll(
			movies,
			range(count, (i) =>
				createMovie({ id: `m${i}`, tmdbId: i + 1, title: `Film ${i}`, path: `Film ${i} (2024)` })
			)
		);
		insertAll(
			movieFiles,
			range(count, (i) =>
				createMovieFile({
					id: `mf${i}`,
					movieId: `m${i}`,
					// Every seventh file already has the name the settings ask for.
					relativePath: i % 7 ? `Film.${i}.2024.1080p.WEB-DL.x264-GRP.mkv` : `Film ${i} (2024).mkv`
				})
			)
		);
		insertAll(series, [
			createSeries({ id: 'sz', tmdbId: 1, title: 'Show A', path: 'Show A' }),
			createSeries({ id: 'sb', tmdbId: 2, title: 'Show B', path: 'Show B' })
		]);
		const show = (i: number) => (i % 2 ? 'sz' : 'sb');
		insertAll(
			episodes,
			range(count, (i) =>
				createEpisode({ id: `e${i}`, seriesId: show(i), episodeNumber: i, title: `Part ${i}` })
			)
		);
		insertAll(
			episodeFiles,
			range(count, (i) =>
				createEpisodeFile({
					id: `ef${i}`,
					seriesId: show(i),
					// Every ninth file has lost its episode, two files claim episode 4.
					episodeIds: i % 9 ? [`e${i === 6 ? 4 : i}`] : [],
					relativePath: `${count - i}.Show.S01E${i}.1080p.WEB-DL.x264-GRP.mkv`
				})
			)
		);
	}

	async function run(msPerClockRead: number) {
		vi.mocked(performance.now).mockImplementation(() => (clock += msPerClockRead));
		const events: RenameStreamEvent[] = [];
		const emit = (event: RenameStreamEvent) => events.push(structuredClone(event));
		const service = new RenamePreviewService();
		const counter = startTurnCounter();
		const movieResult = await service.previewAllMovies(emit);
		const episodeResult = await service.previewAllEpisodes(emit);
		counter.stop();
		return { turns: counter.turns, output: { events, movieResult, episodeResult } };
	}

	it('are the same whether it yields after every file or never', async () => {
		seedSmallLibrary(120);
		const never = await run(0);
		const always = await run(1_000);

		expect(never.turns).toBeLessThan(5);
		expect(always.turns).toBeGreaterThan(200);
		expect(always.output).toEqual(never.output);
	});

	it('keep their order and their progress events of 500 files', async () => {
		seedSmallLibrary(550);
		const { events, episodeResult } = (await run(1_000)).output;

		const filesPerFlush: number[] = [];
		let seen = new Set<string>();
		for (const event of events) {
			if (event.type !== 'items' || event.category === 'collisions') continue;
			if (seen.size === 0 || seen.has(event.category)) {
				filesPerFlush.push(0);
				seen = new Set();
			}
			seen.add(event.category);
			filesPerFlush[filesPerFlush.length - 1] += event.data.length;
		}
		expect(filesPerFlush).toEqual([500, 50, 500, 50]);

		// Series by series, each in the order its files were added.
		const odd = range(275, (i) => 2 * i + 1);
		const even = range(275, (i) => 2 * i);
		const lostEpisode = (i: number) => i % 9 === 0;
		expect(episodeResult.errors.map((item) => item.fileId)).toEqual(
			[...odd, ...even].filter(lostEpisode).map((i) => `ef${i}`)
		);
		expect(episodeResult.willChange.map((item) => item.fileId)).toEqual(
			[...odd, ...even].filter((i) => !lostEpisode(i) && i !== 4 && i !== 6).map((i) => `ef${i}`)
		);
		expect(episodeResult.collisions.map((item) => item.fileId)).toEqual(['ef4', 'ef6']);
	});
});

describe('whole-library preview while series change', () => {
	/**
	 * Series with two files each. The change is made some turns of the event loop
	 * after the first file of the first series was handled.
	 */
	async function previewWithChange(change: () => void, turns = 1, ids = ['one', 'two']) {
		insertAll(
			series,
			ids.map((id, i) => createSeries({ id, tmdbId: i + 1, title: id, path: id }))
		);
		const parts = ids.flatMap((seriesId) => [1, 2].map((n) => ({ seriesId, n })));
		insertAll(
			episodes,
			parts.map(({ seriesId, n }) =>
				createEpisode({ id: `${seriesId}-e${n}`, seriesId, episodeNumber: n, title: `Part ${n}` })
			)
		);
		insertAll(
			episodeFiles,
			parts.map(({ seriesId, n }) =>
				createEpisodeFile({
					id: `${seriesId}-${n}`,
					seriesId,
					episodeIds: [`${seriesId}-e${n}`],
					relativePath: `${seriesId}-${n}.mkv`
				})
			)
		);

		vi.mocked(performance.now).mockImplementation(() => (clock += 1_000));
		const proto = RenamePreviewService.prototype as unknown as Builders;
		const build = proto.buildEpisodePreviewItem;
		let changed = false;
		vi.spyOn(proto, 'buildEpisodePreviewItem').mockImplementation(function (
			this: Builders,
			...args
		) {
			if (!changed) {
				const counter = startTurnCounter(() => {
					if (counter.turns < turns) return;
					counter.stop();
					change();
				});
			}
			changed = true;
			return build.apply(this, args);
		});

		const result = await new RenamePreviewService().previewAllEpisodes();
		return [...result.willChange, ...result.collisions, ...result.errors];
	}

	const setSeries = (id: string, values: Partial<typeof series.$inferInsert>) =>
		testDb.db.update(series).set(values).where(eq(series.id, id)).run();
	const setFile = (id: string, values: Partial<typeof episodeFiles.$inferInsert>) =>
		testDb.db.update(episodeFiles).set(values).where(eq(episodeFiles.id, id)).run();

	it.each([1, 2, 3, 4])(
		'shows a series as it was before or after a rename made at turn %i, never a mix',
		async (turn) => {
			const items = await previewWithChange(() => {
				setSeries('two', { path: 'renamed' });
				setFile('two-1', { relativePath: 'renamed-1.mkv' });
				setFile('two-2', { relativePath: 'renamed-2.mkv' });
			}, turn);

			const paths = items.filter((i) => i.mediaId === 'two').map((i) => i.currentFullPath);
			expect([
				[join('two', 'two-1.mkv'), join('two', 'two-2.mkv')],
				[join('renamed', 'renamed-1.mkv'), join('renamed', 'renamed-2.mkv')]
			]).toContainEqual(paths);
		}
	);

	it.each([1, 2, 3, 4])(
		'never shows a file without its episode when both are deleted at turn %i',
		async (turn) => {
			const items = await previewWithChange(() => {
				testDb.db.delete(episodeFiles).where(eq(episodeFiles.id, 'two-1')).run();
				testDb.db.delete(episodes).where(eq(episodes.id, 'two-e1')).run();
			}, turn);

			const shown = items.filter((i) => i.mediaId === 'two').map((i) => `${i.fileId} ${i.status}`);
			expect([['two-1 will_change', 'two-2 will_change'], ['two-2 will_change']]).toContainEqual(
				shown
			);
		}
	);

	it('leaves out only the series that was deleted before its turn', async () => {
		const loadSeasonYears = vi.spyOn(
			RenamePreviewService.prototype as unknown as { loadSeasonYears(id: string): unknown },
			'loadSeasonYears'
		);
		const items = await previewWithChange(
			() => {
				testDb.db.delete(series).where(eq(series.id, 'two')).run();
			},
			1,
			['one', 'two', 'three']
		);

		expect(items.map((item) => item.fileId)).toEqual(['one-1', 'one-2', 'three-1', 'three-2']);
		expect(loadSeasonYears.mock.calls).toEqual([['one'], ['three']]);
	});

	// Consistent per series, not across them: these two pin the known limit.
	it('lists a file twice that moves to a series still to come', async () => {
		const items = await previewWithChange(() => {
			setFile('one-1', { seriesId: 'two', episodeIds: ['two-e1'] });
		});

		expect(items.map((item) => `${item.mediaId}:${item.fileId}`).sort()).toEqual([
			'one:one-1',
			'one:one-2',
			'two:one-1',
			'two:two-1',
			'two:two-2'
		]);
	});

	it('misses a file that moves to a series already done', async () => {
		const items = await previewWithChange(() => {
			setFile('two-1', { seriesId: 'one', episodeIds: ['one-e1'] });
		});

		expect(items.map((item) => item.fileId)).toEqual(['one-1', 'one-2', 'two-2']);
	});
});
