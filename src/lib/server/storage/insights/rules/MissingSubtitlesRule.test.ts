import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../../test/db-helper.js';
import { episodes, movies, rootFolders, series } from '#lib/server/db/schema.js';
import { createEpisode, createMovie, createSeries } from '../../../../../test/fixtures/index.js';
import { longestRunWithinOneTurn, startTurnCounter } from '../../../../../test/event-loop.js';
import { EVENT_LOOP_BUDGET_MS } from '#lib/server/utils/event-loop.js';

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

const profiles = vi.hoisted(() => ({
	getMovieSubtitleStatus: vi.fn(),
	getSeriesEpisodesMissingSubtitles: vi.fn()
}));
vi.mock('#lib/server/subtitles/services/LanguageProfileService.js', () => ({
	LanguageProfileService: { getInstance: () => profiles }
}));

import { MissingSubtitlesRule, type MissingSubtitlesItem } from './MissingSubtitlesRule.js';
import { missingSubtitlesResolver } from '../items/missing-subtitles.js';
import type { RuleContext } from '../types.js';
import type { StorageInsightRecord } from '#lib/server/db/schema.js';

const ctx = () => ({ db: testDb.db as RuleContext['db'], now: '2026-12-21T00:00:00.000Z' });

const missing = (...tags: string[]) => ({
	satisfied: false,
	missing: tags.map((tag) => ({ tag, variant: 'standard', accessibility: 'any' })),
	existing: []
});
const satisfied = { satisfied: true, missing: [], existing: [] };

describe('MissingSubtitlesRule', () => {
	const rule = new MissingSubtitlesRule();

	afterAll(() => destroyTestDb(testDb));
	beforeEach(async () => {
		await clearTestDb(testDb);
		profiles.getMovieSubtitleStatus.mockReset().mockResolvedValue(satisfied);
		profiles.getSeriesEpisodesMissingSubtitles.mockReset().mockResolvedValue([]);
	});

	it('returns nothing when every item has its subtitles', async () => {
		await testDb.db.insert(movies).values(createMovie({ id: 'm-1', hasFile: true }));
		expect(await rule.evaluate(ctx())).toEqual([]);
	});

	it('lists movies with a file that miss required subtitles, skipping the rest', async () => {
		await testDb.db.insert(movies).values([
			createMovie({ id: 'm-1', tmdbId: 1, title: 'Missing FR', hasFile: true }),
			createMovie({ id: 'm-2', tmdbId: 2, title: 'No file', hasFile: false }),
			createMovie({
				id: 'm-3',
				tmdbId: 3,
				title: 'Opted out',
				hasFile: true,
				wantsSubtitles: false
			})
		]);
		profiles.getMovieSubtitleStatus.mockResolvedValue(missing('fr', 'fr', 'en'));

		const [finding] = await rule.evaluate(ctx());

		expect(profiles.getMovieSubtitleStatus).toHaveBeenCalledTimes(1);
		expect(profiles.getMovieSubtitleStatus).toHaveBeenCalledWith('m-1');
		expect(finding.itemCount).toBe(1);
		expect(finding.summary).toContain('1 movie lacks');
		expect((finding.details as { items: MissingSubtitlesItem[] }).items).toEqual([
			{ itemType: 'movie', id: 'm-1', title: 'Missing FR', missingLanguages: ['fr', 'en'] }
		]);
	});

	it('skips media under an unreachable root folder instead of flagging all of it', async () => {
		await testDb.db.insert(rootFolders).values([
			{ id: 'rf-gone', name: 'Gone', path: '/nonexistent/cinephage-path', mediaType: 'movie' },
			{ id: 'rf-ok', name: 'OK', path: process.cwd(), mediaType: 'movie' }
		]);
		await testDb.db
			.insert(movies)
			.values([
				createMovie({ id: 'm-gone', tmdbId: 1, hasFile: true, rootFolderId: 'rf-gone' }),
				createMovie({ id: 'm-ok', tmdbId: 2, hasFile: true, rootFolderId: 'rf-ok' })
			]);
		await testDb.db.insert(series).values(createSeries({ id: 's-gone', rootFolderId: 'rf-gone' }));
		profiles.getMovieSubtitleStatus.mockResolvedValue(missing('fr'));
		profiles.getSeriesEpisodesMissingSubtitles.mockResolvedValue(['e-1']);

		const [finding] = await rule.evaluate(ctx());

		expect(finding.itemCount).toBe(1);
		expect(profiles.getMovieSubtitleStatus).toHaveBeenCalledTimes(1);
		expect(profiles.getMovieSubtitleStatus).toHaveBeenCalledWith('m-ok');
		expect(profiles.getSeriesEpisodesMissingSubtitles).not.toHaveBeenCalled();
	});

	it('counts series episodes, honouring per-episode opt-outs', async () => {
		await testDb.db.insert(series).values(createSeries({ id: 's-1', title: 'Show' }));
		await testDb.db.insert(episodes).values([
			createEpisode({ id: 'e-1', seriesId: 's-1', episodeNumber: 1, hasFile: true }),
			createEpisode({ id: 'e-2', seriesId: 's-1', episodeNumber: 2, hasFile: true }),
			createEpisode({
				id: 'e-3',
				seriesId: 's-1',
				episodeNumber: 3,
				hasFile: true,
				wantsSubtitlesOverride: false
			})
		]);
		profiles.getSeriesEpisodesMissingSubtitles.mockResolvedValue(['e-1', 'e-2', 'e-3']);

		const [finding] = await rule.evaluate(ctx());

		expect(finding.itemCount).toBe(2);
		expect(finding.summary).toContain('2 episodes lack');
		expect((finding.details as { items: MissingSubtitlesItem[] }).items).toEqual([
			{ itemType: 'series', id: 's-1', title: 'Show', missingEpisodeCount: 2 }
		]);
	});

	it('includes a series that opted out only when an episode opts back in', async () => {
		await testDb.db
			.insert(series)
			.values([
				createSeries({ id: 's-off', tmdbId: 10, title: 'Off', wantsSubtitles: false }),
				createSeries({ id: 's-mixed', tmdbId: 11, title: 'Mixed', wantsSubtitles: false })
			]);
		await testDb.db.insert(episodes).values([
			createEpisode({ id: 'e-off', seriesId: 's-off', hasFile: true }),
			createEpisode({
				id: 'e-in',
				seriesId: 's-mixed',
				hasFile: true,
				wantsSubtitlesOverride: true
			})
		]);
		profiles.getSeriesEpisodesMissingSubtitles.mockResolvedValue(['e-in']);

		const [finding] = await rule.evaluate(ctx());

		expect(profiles.getSeriesEpisodesMissingSubtitles).toHaveBeenCalledTimes(1);
		expect(profiles.getSeriesEpisodesMissingSubtitles).toHaveBeenCalledWith('s-mixed');
		expect(finding.itemCount).toBe(1);
	});

	it('never works past the budget without giving the event loop a turn', async () => {
		const movieRows = Array.from({ length: 200 }, (_, i) =>
			createMovie({ id: `m-${i}`, tmdbId: i + 1, hasFile: true })
		);
		const seriesRows = Array.from({ length: 200 }, (_, i) =>
			createSeries({ id: `s-${i}`, tmdbId: i + 1 })
		);
		await testDb.db.insert(movies).values(movieRows);
		await testDb.db.insert(series).values(seriesRows);

		// Every status costs 1 ms and resolves at once, as the real queries do.
		let clock = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => clock);
		const counter = startTurnCounter();
		const turnOfItem: number[] = [];
		const step = () => {
			clock += 1;
			turnOfItem.push(counter.turns);
		};
		profiles.getMovieSubtitleStatus.mockImplementation(async () => {
			step();
			return missing('fr');
		});
		profiles.getSeriesEpisodesMissingSubtitles.mockImplementation(async () => {
			step();
			return [];
		});

		let findings;
		try {
			findings = await rule.evaluate(ctx());
		} finally {
			counter.stop();
			vi.restoreAllMocks();
		}

		expect(turnOfItem).toHaveLength(400);
		expect(longestRunWithinOneTurn(turnOfItem.slice(0, 200))).toBeLessThanOrEqual(
			EVENT_LOOP_BUDGET_MS
		);
		expect(longestRunWithinOneTurn(turnOfItem.slice(200))).toBeLessThanOrEqual(
			EVENT_LOOP_BUDGET_MS
		);
		const [finding] = findings;
		expect((finding.details as { items: MissingSubtitlesItem[] }).items.map((i) => i.id)).toEqual(
			movieRows.map((movie) => movie.id)
		);
	});
});

describe('missingSubtitlesResolver', () => {
	it('links movies and series to their library pages', async () => {
		const items: MissingSubtitlesItem[] = [
			{ itemType: 'movie', id: 'm-1', title: 'Movie', missingLanguages: ['fr'] },
			{ itemType: 'series', id: 's-1', title: 'Show', missingEpisodeCount: 3 }
		];
		const result = await missingSubtitlesResolver({
			db: testDb.db as RuleContext['db'],
			insight: { detailsJson: JSON.stringify({ items }) } as StorageInsightRecord,
			page: 1,
			limit: 10
		});

		expect(result.total).toBe(2);
		expect(result.items[0]).toMatchObject({
			kind: 'movie',
			href: '/library/movie/m-1',
			badges: [{ label: 'fr' }]
		});
		expect(result.items[1]).toMatchObject({
			kind: 'series',
			href: '/library/tv/s-1',
			badges: [{ label: '3 episodes' }]
		});
	});
});
