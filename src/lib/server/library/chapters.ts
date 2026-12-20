/**
 * Chapter markers from ffprobe output.
 *
 * `MediaInfoService` persists the parsed chapters as `mediaInfo.chapters` at
 * probe time. Rows imported before chapter extraction existed have no field;
 * `resolveMediaChapters` probes them on demand and caches the result per path
 * and size for the life of the process, mirroring `stream-probe.ts`.
 */

import { runFFprobe, type FFprobeChapter } from './ffprobe.js';
import type { MediaChapter } from '#lib/types/playback.js';
import type { MediaInfoSummaryLike } from './stream-inventory.js';

const CACHE_LIMIT = 100;
const cache = new Map<string, MediaChapter[]>();

function parseTimestamp(value: string | undefined): number | null {
	if (value === undefined) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function parseClock(chapter: FFprobeChapter, side: 'start' | 'end'): number | null {
	const seconds = parseTimestamp(side === 'start' ? chapter.start_time : chapter.end_time);
	if (seconds !== null) return seconds;

	const ticks = side === 'start' ? chapter.start : chapter.end;
	if (typeof ticks !== 'number' || !Number.isFinite(ticks)) return null;
	const timeBase = chapter.time_base?.split('/').map(Number);
	if (!timeBase || timeBase.length !== 2 || !timeBase[0] || !timeBase[1]) return null;
	return (ticks * timeBase[0]) / timeBase[1];
}

/**
 * Normalize ffprobe chapter output into non-overlapping file-time markers.
 * Chapters missing an end time get the next chapter's start (or the file
 * duration for the last chapter). Unnamed chapters keep `title: null`.
 */
export function parseChapters(
	chapters: FFprobeChapter[] | undefined,
	durationSec?: number
): MediaChapter[] {
	if (!chapters || chapters.length === 0) return [];

	const timed = chapters
		.map((chapter) => ({
			start: parseClock(chapter, 'start'),
			end: parseClock(chapter, 'end'),
			title: chapter.tags?.title?.trim() || null
		}))
		.filter(
			(chapter): chapter is { start: number; end: number | null; title: string | null } =>
				chapter.start !== null && chapter.start >= 0
		)
		.sort((a, b) => a.start - b.start);

	const result: MediaChapter[] = [];
	for (let index = 0; index < timed.length; index += 1) {
		const chapter = timed[index];
		const nextStart = timed[index + 1]?.start;
		let end = chapter.end;
		if (end === null || end <= chapter.start) {
			end =
				nextStart ??
				(durationSec !== undefined && durationSec > chapter.start ? durationSec : null);
		}
		if (end === null || end <= chapter.start) continue;
		result.push({
			index: result.length,
			title: chapter.title,
			startSec: chapter.start,
			endSec: end
		});
	}
	return result;
}

function remember(key: string, chapters: MediaChapter[]): void {
	if (cache.size >= CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, chapters);
}

/** Drop cached chapters (tests). */
export function clearChapterCache(): void {
	cache.clear();
}

/**
 * Return the persisted chapters when the row was probed after this feature
 * landed; otherwise probe the file once and cache the parsed list. Probing
 * failures fall back to an empty list rather than blocking playback.
 */
export async function resolveMediaChapters(
	filePath: string,
	size: number,
	mediaInfo: MediaInfoSummaryLike | null | undefined
): Promise<MediaChapter[]> {
	if (Array.isArray(mediaInfo?.chapters)) return mediaInfo.chapters;

	const key = `${filePath}|${size}`;
	const cached = cache.get(key);
	if (cached) return cached;

	const output = await runFFprobe(filePath);
	if (!output) return [];

	const duration = parseTimestamp(output.format?.duration);
	const chapters = parseChapters(output.chapters, duration ?? undefined);
	remember(key, chapters);
	return chapters;
}
