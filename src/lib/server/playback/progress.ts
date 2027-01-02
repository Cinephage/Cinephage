/**
 * Server-owned playback progress (Jellyfin's UserItemData resume state).
 *
 * The player reports its position with a client playback-session id and a
 * monotonic sequence; a late report from the same session never rewinds the
 * stored row. Resume ignores completed watches.
 */

import { and, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	episodeFiles,
	movieFiles,
	playbackProgress,
	type PlaybackProgressRecord
} from '#lib/server/db/schema.js';

export type PlaybackProgressKind = 'movie' | 'episode';

export interface PlaybackProgressView {
	kind: PlaybackProgressKind;
	fileId: string;
	positionSec: number;
	durationSec: number;
	completed: boolean;
	updatedAt: string;
}

const MAX_SECONDS = 604_800;

function toView(row: PlaybackProgressRecord): PlaybackProgressView {
	return {
		kind: row.kind as PlaybackProgressKind,
		fileId: row.fileId,
		positionSec: Math.round(row.positionMs) / 1000,
		durationSec: Math.round(row.durationMs) / 1000,
		completed: row.completed,
		updatedAt: row.updatedAt
	};
}

export async function getPlaybackProgress(
	userId: string,
	kind: PlaybackProgressKind,
	fileId: string
): Promise<PlaybackProgressView | null> {
	const row = await db
		.select()
		.from(playbackProgress)
		.where(
			and(
				eq(playbackProgress.userId, userId),
				eq(playbackProgress.kind, kind),
				eq(playbackProgress.fileId, fileId)
			)
		)
		.get();
	return row ? toView(row) : null;
}

/** Every episode watch row of one series for the signed-in user. */
export async function listSeriesProgress(
	userId: string,
	seriesId: string
): Promise<PlaybackProgressView[]> {
	const rows = await db
		.select({
			fileId: playbackProgress.fileId,
			positionMs: playbackProgress.positionMs,
			durationMs: playbackProgress.durationMs,
			completed: playbackProgress.completed,
			updatedAt: playbackProgress.updatedAt
		})
		.from(playbackProgress)
		.innerJoin(episodeFiles, eq(episodeFiles.id, playbackProgress.fileId))
		.where(
			and(
				eq(playbackProgress.userId, userId),
				eq(playbackProgress.kind, 'episode'),
				eq(episodeFiles.seriesId, seriesId)
			)
		)
		.all();
	return rows.map((row) => ({
		kind: 'episode' as const,
		fileId: row.fileId,
		positionSec: Math.round(row.positionMs) / 1000,
		durationSec: Math.round(row.durationMs) / 1000,
		completed: row.completed,
		updatedAt: row.updatedAt
	}));
}

export async function clearPlaybackProgress(
	userId: string,
	kind: PlaybackProgressKind,
	fileId: string
): Promise<void> {
	await db
		.delete(playbackProgress)
		.where(
			and(
				eq(playbackProgress.userId, userId),
				eq(playbackProgress.kind, kind),
				eq(playbackProgress.fileId, fileId)
			)
		);
}

/** Whether the library file row exists (progress is never stored for ghosts). */
export async function playbackFileExists(
	kind: PlaybackProgressKind,
	fileId: string
): Promise<boolean> {
	const row =
		kind === 'movie'
			? await db
					.select({ id: movieFiles.id })
					.from(movieFiles)
					.where(eq(movieFiles.id, fileId))
					.get()
			: await db
					.select({ id: episodeFiles.id })
					.from(episodeFiles)
					.where(eq(episodeFiles.id, fileId))
					.get();
	return row !== undefined;
}

export interface SavePlaybackProgressInput {
	kind: PlaybackProgressKind;
	fileId: string;
	positionSec: number;
	durationSec: number;
	completed?: boolean;
	/** Client playback session id; together with `seq` guards against late reports. */
	clientSessionId?: string;
	seq?: number;
}

export interface SavePlaybackProgressResult {
	progress: PlaybackProgressView;
	stale: boolean;
}

export async function savePlaybackProgress(
	userId: string,
	input: SavePlaybackProgressInput
): Promise<SavePlaybackProgressResult> {
	const positionSec = Math.min(Math.max(0, input.positionSec), MAX_SECONDS);
	const durationSec = Math.min(Math.max(0, input.durationSec), MAX_SECONDS);
	const completed = input.completed ?? (durationSec > 0 && positionSec >= durationSec * 0.95);

	const existing = await db
		.select()
		.from(playbackProgress)
		.where(
			and(
				eq(playbackProgress.userId, userId),
				eq(playbackProgress.kind, input.kind),
				eq(playbackProgress.fileId, input.fileId)
			)
		)
		.get();

	if (
		existing &&
		input.clientSessionId &&
		input.seq !== undefined &&
		existing.clientSessionId === input.clientSessionId &&
		input.seq < existing.reportSeq
	) {
		return { progress: toView(existing), stale: true };
	}

	const now = new Date().toISOString();
	const reportSeq = input.seq ?? existing?.reportSeq ?? 0;
	const values = {
		userId,
		kind: input.kind,
		fileId: input.fileId,
		positionMs: Math.round(positionSec * 1000),
		durationMs: Math.round(durationSec * 1000),
		completed,
		clientSessionId: input.clientSessionId ?? null,
		reportSeq,
		updatedAt: now,
		createdAt: existing?.createdAt ?? now
	};

	await db
		.insert(playbackProgress)
		.values(values)
		.onConflictDoUpdate({
			target: [playbackProgress.userId, playbackProgress.kind, playbackProgress.fileId],
			set: {
				positionMs: values.positionMs,
				durationMs: values.durationMs,
				completed: values.completed,
				clientSessionId: values.clientSessionId,
				reportSeq: values.reportSeq,
				updatedAt: values.updatedAt
			},
			// Enforce the sequence guard in SQL as well: two reports for the
			// same client session that read the row before either wrote must
			// not let the older one land on top of the newer one.
			where: sql`NOT (${playbackProgress.clientSessionId} IS NOT NULL AND ${playbackProgress.clientSessionId} = ${values.clientSessionId} AND ${values.reportSeq} < ${playbackProgress.reportSeq})`
		});

	const stored = await db
		.select()
		.from(playbackProgress)
		.where(
			and(
				eq(playbackProgress.userId, userId),
				eq(playbackProgress.kind, input.kind),
				eq(playbackProgress.fileId, input.fileId)
			)
		)
		.get();
	const final = stored ?? (values as PlaybackProgressRecord);
	const stale =
		input.seq !== undefined &&
		input.clientSessionId !== undefined &&
		final.clientSessionId === input.clientSessionId &&
		final.reportSeq > input.seq;

	return {
		progress: toView(final),
		stale
	};
}
