/**
 * The import of an automatic pack leaves the files of unmonitored episodes
 * alone, so the decision about a pack must not count them as a gain. Real
 * database, decision pipeline and scoring.
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb, type TestDatabase } from '../../../test/db-helper';
import { episodeFiles, episodes, scoringProfiles, seasons, series } from '#lib/server/db/schema.js';
import type { GrabRequest } from './grab-types.js';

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

const { grabService } = await import('./GrabService.js');

const PACK = 'Test.Show.S01.1080p.BluRay.x264-NEW';
const GB = 1024 ** 3;

afterAll(() => destroyTestDb(testDb));

beforeEach(() => {
	for (const table of [episodeFiles, episodes, seasons, series, scoringProfiles])
		testDb.db.delete(table).run();
	testDb.db
		.insert(scoringProfiles)
		.values({
			id: 'profile',
			name: 'Resolution only',
			upgradesAllowed: true,
			minScore: 0,
			minScoreIncrement: 10,
			formatScores: { 'resolution-1080p': 1000, 'resolution-480p': 100 }
		})
		.run();
	testDb.db
		.insert(series)
		.values({
			id: 's',
			tmdbId: 1,
			title: 'Test Show',
			path: 'Test Show',
			monitored: true,
			scoringProfileId: 'profile'
		})
		.run();
	testDb.db.insert(seasons).values({ id: 's1', seriesId: 's', seasonNumber: 1 }).run();
});

function addEpisode(
	episodeNumber: number,
	sceneName: string,
	monitored: boolean,
	extension = 'mkv'
) {
	const id = `e${episodeNumber}`;
	testDb.db
		.insert(episodes)
		.values({
			id,
			seriesId: 's',
			seasonId: 's1',
			seasonNumber: 1,
			episodeNumber,
			monitored,
			hasFile: true
		})
		.run();
	testDb.db
		.insert(episodeFiles)
		.values({
			seriesId: 's',
			seasonNumber: 1,
			episodeIds: [id],
			relativePath: `Season 01/${id}.${extension}`,
			sceneName,
			size: 2 * GB
		})
		.run();
}

function decide(options: Partial<GrabRequest['options']> = {}) {
	return grabService.preview({
		release: { title: PACK, protocol: 'torrent', size: 8 * GB },
		target: {
			type: 'season',
			seriesId: 's',
			seasonNumber: 1,
			episodeIds: ['e1', 'e2', 'e3', 'e4']
		},
		options: {
			force: false,
			skipBlocklist: false,
			allowSidegrade: false,
			isAutomatic: true,
			isUpgrade: true,
			grabReason: 'upgrade',
			...options
		}
	} as GrabRequest);
}

it('does not take a pack again for the files that its import left alone', async () => {
	// Episode 1 got its file from this pack, which has no episode 4.
	addEpisode(1, PACK, true);
	addEpisode(2, 'Test.Show.S01E02.480p.HDTV.x264-OLD', false);
	addEpisode(3, 'Test.Show.S01E03.480p.HDTV.x264-OLD', false);
	addEpisode(4, 'Test.Show.S01E04.480p.HDTV.x264-OLD', true);

	const { success, decision } = await decide();
	expect(success).toBe(false);
	expect(decision.reason).toContain('Not enough episodes benefit (1/4 improved)');

	// Everything it brings is imported when the user started the search.
	expect((await decide({ grabReason: 'manual' })).success).toBe(true);
});

it('takes a pack that is better for most episodes when they are monitored', async () => {
	addEpisode(1, PACK, true);
	for (const episode of [2, 3, 4]) {
		addEpisode(episode, `Test.Show.S01E0${episode}.480p.HDTV.x264-OLD`, true);
	}
	expect((await decide()).success).toBe(true);
});

it('counts a streaming placeholder, which the import does replace', async () => {
	addEpisode(1, PACK, true);
	addEpisode(2, 'Test.Show.S01E02.480p.HDTV.x264-OLD', false, 'strm');
	addEpisode(3, 'Test.Show.S01E03.480p.HDTV.x264-OLD', false, 'strm');
	addEpisode(4, 'Test.Show.S01E04.480p.HDTV.x264-OLD', true);
	expect((await decide()).success).toBe(true);
});
