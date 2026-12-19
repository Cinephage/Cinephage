/**
 * Media segments: typed time ranges (intro, recap, credits, preview) for a
 * library file — the server primitive behind Skip Intro / Skip Recap / Skip
 * Credits, mirroring Jellyfin's media segments.
 *
 * v1 detector reads container chapter names (the same source as Jellyfin's
 * official Chapter Segments Provider). Rows are derived lazily the first time
 * a file is negotiated and persisted in `media_segments`, keyed by kind + file
 * id, so the player reads them from `/api/playback/start` with no extra call.
 * A future detector (audio fingerprinting) writes the same table with a
 * different `source`, and existing rows are left alone.
 */

import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { mediaSegments } from '#lib/server/db/schema.js';
import type { MediaChapter } from '#lib/types/playback.js';

export type MediaSegmentType = 'intro' | 'recap' | 'credits' | 'preview';
export type MediaSegmentSource = 'chapters' | 'manual' | 'chromaprint';

export interface MediaSegment {
	id: string;
	type: MediaSegmentType;
	startSec: number;
	endSec: number;
	source: MediaSegmentSource;
}

interface ChapterSegmentRule {
	type: MediaSegmentType;
	pattern: RegExp;
	minSec: number;
	maxSec: number;
	/** Segment must start before this fraction of the file (when duration is known). */
	maxStartFraction: number;
}

/**
 * Chapter-name vocabulary, checked in this order so "Opening Credits" lands on
 * intro rather than credits. Kept deliberately narrow: a wrong guess skips
 * real content, so only unambiguous words match.
 */
const CHAPTER_RULES: readonly ChapterSegmentRule[] = [
	{
		type: 'recap',
		pattern: /\b(recap|previously(\s+on)?|last\s+time|story\s+so\s+far)\b/i,
		minSec: 3,
		maxSec: 240,
		maxStartFraction: 0.4
	},
	{
		type: 'intro',
		pattern:
			/\b(intro|opening(\s+credits|\s+theme)?|main\s+titles|title\s+sequence|theme\s+song)\b/i,
		minSec: 3,
		maxSec: 420,
		maxStartFraction: 0.5
	},
	{
		type: 'credits',
		pattern: /\b(end\s+credits|closing\s+credits|end\s+titles|credits|outro|ending)\b/i,
		minSec: 3,
		maxSec: 1200,
		maxStartFraction: 1
	},
	{
		type: 'preview',
		pattern: /\b(next\s+episode|next\s+time|on\s+the\s+next|preview)\b/i,
		minSec: 2,
		maxSec: 240,
		maxStartFraction: 1
	}
];

function classifyChapterTitle(title: string): MediaSegmentType | null {
	for (const rule of CHAPTER_RULES) {
		if (rule.pattern.test(title)) return rule.type;
	}
	return null;
}

/**
 * Derive segments from a file's chapters. Recaps must sit near the start and
 * credits near the end when the duration is known; a chapter covering most of
 * the file is rejected so a mislabelled single-chapter file cannot skip a
 * feature. Output is sorted by start time.
 */
export function detectChapterSegments(
	chapters: readonly MediaChapter[],
	durationSec?: number | null
): Array<{ type: MediaSegmentType; startSec: number; endSec: number }> {
	const duration =
		typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
			? durationSec
			: null;
	const found: Array<{ type: MediaSegmentType; startSec: number; endSec: number }> = [];

	for (const chapter of chapters) {
		const title = chapter.title?.trim();
		if (!title) continue;
		const type = classifyChapterTitle(title);
		if (!type) continue;
		const rule = CHAPTER_RULES.find((entry) => entry.type === type)!;
		const startSec = Number(chapter.startSec);
		const endSec = Number(chapter.endSec);
		if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
		if (startSec < 0 || endSec <= startSec) continue;
		if (duration !== null) {
			if (endSec > duration + 1) continue;
			if (startSec > duration * rule.maxStartFraction) continue;
			if (type === 'credits' && startSec < duration * 0.5) continue;
			if (type === 'preview' && startSec < duration * 0.5) continue;
			// A segment longer than the file's tail guard is a mislabel.
			if (endSec - startSec > duration * 0.5) continue;
		}
		const length = endSec - startSec;
		if (length < rule.minSec || length > rule.maxSec) continue;
		found.push({ type, startSec, endSec: duration !== null ? Math.min(endSec, duration) : endSec });
	}

	return found.sort((a, b) => a.startSec - b.startSec);
}

function toSegment(row: typeof mediaSegments.$inferSelect): MediaSegment {
	return {
		id: row.id,
		type: row.type as MediaSegmentType,
		startSec: row.startSec,
		endSec: row.endSec,
		source: row.source as MediaSegmentSource
	};
}

/** Stored segments for one library file, ordered by start time. */
export async function getSegmentsForFile(
	kind: 'movie' | 'episode',
	fileId: string
): Promise<MediaSegment[]> {
	const rows = await db
		.select()
		.from(mediaSegments)
		.where(and(eq(mediaSegments.kind, kind), eq(mediaSegments.fileId, fileId)))
		.orderBy(asc(mediaSegments.startSec));
	return rows.map(toSegment);
}

/**
 * Return the segments for a file, deriving and storing chapter-based ones on
 * first use. If the file already has stored rows (from any source) they win;
 * chapters are never re-derived over existing data.
 */
export async function ensureSegmentsForFile(
	kind: 'movie' | 'episode',
	fileId: string,
	chapters: readonly MediaChapter[],
	durationSec?: number | null
): Promise<MediaSegment[]> {
	const existing = await getSegmentsForFile(kind, fileId);
	if (existing.length > 0 || chapters.length === 0) return existing;

	const detected = detectChapterSegments(chapters, durationSec);
	if (detected.length === 0) return [];

	const now = new Date().toISOString();
	await db
		.insert(mediaSegments)
		.values(
			detected.map((segment) => ({
				id: randomUUID(),
				kind,
				fileId,
				type: segment.type,
				startSec: segment.startSec,
				endSec: segment.endSec,
				source: 'chapters' as const,
				createdAt: now,
				updatedAt: now
			}))
		)
		.onConflictDoNothing();
	return getSegmentsForFile(kind, fileId);
}
