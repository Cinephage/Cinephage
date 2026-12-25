import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, clearTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { detectChapterSegments, ensureSegmentsForFile, getSegmentsForFile } from './segments.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

const DURATION = 1800;

function chapter(index: number, title: string | null, startSec: number, endSec: number) {
	return { index, title, startSec, endSec };
}

describe('detectChapterSegments', () => {
	it('classifies intro, recap, credits and preview chapters by name', () => {
		const segments = detectChapterSegments(
			[
				chapter(0, 'Previously On', 0, 45),
				chapter(1, 'Opening Credits', 45, 105),
				chapter(2, 'Act One', 105, 1500),
				chapter(3, 'End Credits', 1680, 1770),
				chapter(4, 'Next Episode', 1770, 1800)
			],
			DURATION
		);
		expect(segments).toEqual([
			{ type: 'recap', startSec: 0, endSec: 45 },
			{ type: 'intro', startSec: 45, endSec: 105 },
			{ type: 'credits', startSec: 1680, endSec: 1770 },
			{ type: 'preview', startSec: 1770, endSec: 1800 }
		]);
	});

	it('maps "Opening Credits" to intro, not credits', () => {
		expect(detectChapterSegments([chapter(0, 'Opening Credits', 60, 130)], DURATION)).toEqual([
			{ type: 'intro', startSec: 60, endSec: 130 }
		]);
	});

	it('ignores unnamed chapters, ordinary titles and zero-length chapters', () => {
		expect(
			detectChapterSegments(
				[
					chapter(0, null, 0, 90),
					chapter(1, 'Act One', 0, 600),
					chapter(2, 'Credits', 600, 600),
					chapter(3, 'Interview', 900, 1000)
				],
				DURATION
			)
		).toEqual([]);
	});

	it('rejects implausible chapters: too long, misplaced credits or covering half the film', () => {
		// credits before the midpoint are not the end credits
		expect(detectChapterSegments([chapter(0, 'Credits', 30, 90)], DURATION)).toEqual([]);
		// an "Intro" covering more than the guard is a mislabel
		expect(detectChapterSegments([chapter(0, 'Intro', 0, 1000)], DURATION)).toEqual([]);
		// too short to be a real intro (a 1-second chapter)
		expect(detectChapterSegments([chapter(0, 'Intro', 0, 1)], DURATION)).toEqual([]);
		// chapter ending past the duration is dropped
		expect(detectChapterSegments([chapter(0, 'End Credits', 1700, 2000)], DURATION)).toEqual([]);
	});

	it('keeps a truthful movie end-credits chapter', () => {
		expect(detectChapterSegments([chapter(0, 'Credits', 6000, 6420)], 7200)).toEqual([
			{ type: 'credits', startSec: 6000, endSec: 6420 }
		]);
	});
});

describe('segment storage', () => {
	beforeEach(() => clearTestDb(testDb));

	it('derives chapter segments once and serves stored rows afterwards', async () => {
		const chapters = [
			chapter(0, 'Recap', 0, 40),
			chapter(1, 'Intro', 40, 100),
			chapter(2, 'End Credits', 1700, 1790)
		];
		const first = await ensureSegmentsForFile('episode', 'ef-1', chapters, DURATION);
		expect(first.map((s) => s.type)).toEqual(['recap', 'intro', 'credits']);
		expect(first.every((s) => s.source === 'chapters')).toBe(true);

		// Second call returns the same rows even if chapters differ: stored wins.
		const second = await ensureSegmentsForFile('episode', 'ef-1', [], DURATION);
		expect(second).toEqual(first);
		const stored = await getSegmentsForFile('episode', 'ef-1');
		expect(stored).toHaveLength(3);
	});

	it('stores nothing for files without chapter segments', async () => {
		const result = await ensureSegmentsForFile(
			'movie',
			'mf-none',
			[chapter(0, 'Scene 1', 0, 600)],
			DURATION
		);
		expect(result).toEqual([]);
		expect(await getSegmentsForFile('movie', 'mf-none')).toEqual([]);
	});

	it('keeps rows separate per kind and file', async () => {
		await ensureSegmentsForFile('episode', 'shared-id', [chapter(0, 'Intro', 5, 60)], DURATION);
		await ensureSegmentsForFile('movie', 'shared-id', [chapter(0, 'Intro', 5, 60)], DURATION);
		expect(await getSegmentsForFile('episode', 'shared-id')).toHaveLength(1);
		expect(await getSegmentsForFile('movie', 'shared-id')).toHaveLength(1);
		expect(await getSegmentsForFile('movie', 'other-id')).toEqual([]);
	});

	it('stores one row per segment when first negotiation runs concurrently', async () => {
		const chapters = [
			chapter(0, 'Recap', 0, 40),
			chapter(1, 'Intro', 40, 100),
			chapter(2, 'End Credits', 1700, 1790)
		];
		const results = await Promise.all([
			ensureSegmentsForFile('episode', 'ef-race', chapters, DURATION),
			ensureSegmentsForFile('episode', 'ef-race', chapters, DURATION)
		]);
		expect(results[0]).toHaveLength(3);
		expect(results[1]).toHaveLength(3);
		expect(await getSegmentsForFile('episode', 'ef-race')).toHaveLength(3);
	});
});
