/**
 * Per-user music listening state: play count, last played, resume position.
 *
 * One row per (user, track), updated in place by the player's progress
 * reports. A new client session id counts as a new play; the same session's
 * lower report sequence is stale and leaves the row alone, the same guard
 * video progress uses.
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { musicPlayState, type MusicPlayStateRecord } from '#lib/server/db/schema.js';
import { listTrackCardsByIds, type MusicTrackCard } from './track-cards.js';

const MAX_SECONDS = 604_800;
/** A track counts as played/completed once it passes 95% of its duration. */
export const MUSIC_COMPLETE_RATIO = 0.95;

export interface MusicProgressView {
	trackId: string;
	positionSec: number;
	durationSec: number;
	completed: boolean;
	playCount: number;
	updatedAt: string;
}

export interface MusicProgressInput {
	trackId: string;
	positionSec: number;
	durationSec: number;
	completed?: boolean;
	clientSessionId?: string;
	seq?: number;
	event?: 'play' | 'progress' | 'complete';
}

function clampSeconds(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(MAX_SECONDS, value));
}

function toView(row: MusicPlayStateRecord): MusicProgressView {
	return {
		trackId: row.trackId,
		positionSec: Math.round(row.positionMs) / 1000,
		durationSec: Math.round(row.durationMs) / 1000,
		completed: row.completed,
		playCount: row.playCount,
		updatedAt: row.lastPlayedAt
	};
}

function getRow(userId: string, trackId: string): MusicPlayStateRecord | null {
	return (
		db
			.select()
			.from(musicPlayState)
			.where(and(eq(musicPlayState.userId, userId), eq(musicPlayState.trackId, trackId)))
			.get() ?? null
	);
}

export function getMusicProgress(userId: string, trackId: string): MusicProgressView | null {
	const row = getRow(userId, trackId);
	return row ? toView(row) : null;
}

export function saveMusicProgress(
	userId: string,
	input: MusicProgressInput
): { progress: MusicProgressView; stale: boolean } {
	const existing = getRow(userId, input.trackId);
	const positionSec = clampSeconds(input.positionSec);
	const durationSec = clampSeconds(input.durationSec);

	// A late report from the same playback session never rewinds the row.
	if (
		existing &&
		input.clientSessionId &&
		input.clientSessionId === existing.clientSessionId &&
		typeof input.seq === 'number' &&
		input.seq < existing.reportSeq
	) {
		return { progress: toView(existing), stale: true };
	}

	const sameSession =
		existing !== null &&
		input.clientSessionId !== undefined &&
		input.clientSessionId === existing.clientSessionId;
	const nextPlayCount = existing ? existing.playCount + (sameSession ? 0 : 1) : 1;
	const completed =
		input.completed === true ||
		(durationSec > 0 &&
			(positionSec / durationSec >= MUSIC_COMPLETE_RATIO || input.event === 'complete'));
	const now = new Date().toISOString();
	const values = {
		userId,
		trackId: input.trackId,
		positionMs: Math.round(positionSec * 1000),
		durationMs: Math.round(durationSec * 1000),
		completed,
		playCount: nextPlayCount,
		firstPlayedAt: existing?.firstPlayedAt ?? now,
		lastPlayedAt: now,
		clientSessionId: input.clientSessionId ?? existing?.clientSessionId ?? null,
		reportSeq: input.seq ?? (sameSession ? (existing?.reportSeq ?? 0) : 0)
	};

	db.insert(musicPlayState)
		.values(values)
		.onConflictDoUpdate({
			target: [musicPlayState.userId, musicPlayState.trackId],
			set: {
				positionMs: values.positionMs,
				durationMs: values.durationMs,
				completed: values.completed,
				playCount: values.playCount,
				firstPlayedAt: values.firstPlayedAt,
				lastPlayedAt: values.lastPlayedAt,
				clientSessionId: values.clientSessionId,
				reportSeq: values.reportSeq
			}
		})
		.run();

	return { progress: toView(getRow(userId, input.trackId)!), stale: false };
}

export function clearMusicProgress(userId: string, trackId: string): void {
	db.delete(musicPlayState)
		.where(and(eq(musicPlayState.userId, userId), eq(musicPlayState.trackId, trackId)))
		.run();
}

/** The user's recently played tracks, newest first. */
export function listRecentTracks(userId: string, limit = 20): MusicTrackCard[] {
	const cap = Math.max(1, Math.min(limit, 100));
	const rows = db
		.select({ trackId: musicPlayState.trackId })
		.from(musicPlayState)
		.where(eq(musicPlayState.userId, userId))
		.orderBy(desc(musicPlayState.lastPlayedAt))
		.limit(cap)
		.all();
	return listTrackCardsByIds(rows.map((row) => row.trackId));
}

/** Recently played album ids, newest play first, one entry per album. */
export function listRecentAlbumIds(userId: string, limit = 12): string[] {
	const rows = db
		.select({
			albumId: sql<string>`(select album_id from tracks where tracks.id = ${musicPlayState.trackId})`,
			lastPlayedAt: sql<string>`max(${musicPlayState.lastPlayedAt})`
		})
		.from(musicPlayState)
		.where(eq(musicPlayState.userId, userId))
		.groupBy(sql`(select album_id from tracks where tracks.id = ${musicPlayState.trackId})`)
		.orderBy(desc(sql`max(${musicPlayState.lastPlayedAt})`))
		.limit(Math.max(1, Math.min(limit, 100)))
		.all();
	return rows.map((row) => row.albumId).filter(Boolean);
}
