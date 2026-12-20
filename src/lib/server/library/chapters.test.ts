import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FFprobeOutput } from './ffprobe.js';

const ffprobeMock = vi.hoisted(() => ({ runFFprobe: vi.fn() }));

vi.mock('./ffprobe.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./ffprobe.js')>();
	return { ...actual, runFFprobe: ffprobeMock.runFFprobe };
});

const { clearChapterCache, parseChapters, resolveMediaChapters } = await import('./chapters.js');

function outputWithChapters(chapters: unknown[], duration = '7200'): FFprobeOutput {
	return {
		streams: [],
		format: {
			filename: '/movies/Film.mkv',
			nb_streams: 0,
			nb_programs: 0,
			format_name: 'matroska,webm',
			format_long_name: 'Matroska / WebM',
			duration,
			probe_score: 100
		},
		chapters
	} as unknown as FFprobeOutput;
}

beforeEach(() => {
	clearChapterCache();
	ffprobeMock.runFFprobe.mockReset();
});

describe('parseChapters', () => {
	it('normalizes titles, indexes and missing end times', () => {
		expect(
			parseChapters(
				[
					{
						time_base: '1/1000000000',
						start: 0,
						start_time: '0.000000',
						end: 600000000000,
						end_time: '600.000000',
						tags: { title: ' Opening ' }
					},
					{
						time_base: '1/1000000000',
						start: 600000000000,
						start_time: '600.000000',
						end: 900000000000,
						end_time: '900.000000'
					},
					{
						time_base: '1/1000',
						start: 900000,
						start_time: '900.000000',
						tags: { title: 'Credits' }
					}
				],
				1200
			)
		).toEqual([
			{ index: 0, title: 'Opening', startSec: 0, endSec: 600 },
			{ index: 1, title: null, startSec: 600, endSec: 900 },
			{ index: 2, title: 'Credits', startSec: 900, endSec: 1200 }
		]);
	});

	it('falls back to time_base ticks and drops invalid/empty chapters', () => {
		expect(
			parseChapters(
				[
					{
						time_base: '1/1000',
						start: 1000,
						end: 5000,
						tags: { title: 'Derived' }
					},
					{ start_time: 'not-a-number' },
					{ start_time: '50', end_time: '40', tags: { title: 'Backwards' } }
				],
				60
			)
		).toEqual([
			{ index: 0, title: 'Derived', startSec: 1, endSec: 5 },
			{ index: 1, title: 'Backwards', startSec: 50, endSec: 60 }
		]);
		expect(parseChapters(undefined)).toEqual([]);
		expect(parseChapters([])).toEqual([]);
	});
});

describe('resolveMediaChapters', () => {
	it('returns persisted chapters without probing', async () => {
		const persisted = [{ index: 0, title: 'Saved', startSec: 0, endSec: 10 }];
		const result = await resolveMediaChapters('/movies/Film.mkv', 10, {
			chapters: persisted
		});
		expect(result).toBe(persisted);
		expect(ffprobeMock.runFFprobe).not.toHaveBeenCalled();
	});

	it('probes a legacy row once, caches the parsed chapters and preserves empty results', async () => {
		ffprobeMock.runFFprobe.mockResolvedValue(
			outputWithChapters([
				{
					time_base: '1/1000000000',
					start_time: '0.000000',
					end_time: '6354.000000',
					tags: { title: 'Part 01' }
				},
				{
					time_base: '1/1000000000',
					start_time: '6354.000000',
					end_time: '6674.336000',
					tags: { title: 'Credits' }
				}
			])
		);

		const first = await resolveMediaChapters('/movies/Arrival.mkv', 100, {});
		expect(first).toEqual([
			{ index: 0, title: 'Part 01', startSec: 0, endSec: 6354 },
			{ index: 1, title: 'Credits', startSec: 6354, endSec: 6674.336 }
		]);
		const second = await resolveMediaChapters('/movies/Arrival.mkv', 100, {});
		expect(second).toEqual(first);
		expect(ffprobeMock.runFFprobe).toHaveBeenCalledTimes(1);

		ffprobeMock.runFFprobe.mockResolvedValueOnce(outputWithChapters([]));
		expect(await resolveMediaChapters('/movies/Megamind.mp4', 200, {})).toEqual([]);
		expect(await resolveMediaChapters('/movies/Megamind.mp4', 200, {})).toEqual([]);
		expect(ffprobeMock.runFFprobe).toHaveBeenCalledTimes(2);
	});

	it('falls back to an empty list when probing fails', async () => {
		ffprobeMock.runFFprobe.mockResolvedValue(null);
		expect(await resolveMediaChapters('/movies/Broken.mkv', 10, null)).toEqual([]);
	});
});
