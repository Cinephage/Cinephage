/**
 * Likes: one explicit "I love this" per account and catalogue item.
 *
 * The store is media-kind agnostic on purpose: `media_kind` + `media_id` is
 * the item's own identity ('music-track' today; 'movie' / 'series' when those
 * surfaces grow a heart). Smart-list scoring asks this module for a user's
 * liked ids instead of keeping its own flags, so a like means the same thing
 * wherever a list reads it.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { mediaLikes } from '#lib/server/db/schema.js';

export const LIKE_KINDS = ['music-track', 'movie', 'series'] as const;
export type LikeKind = (typeof LIKE_KINDS)[number];

export function isLikeKind(value: unknown): value is LikeKind {
	return typeof value === 'string' && (LIKE_KINDS as readonly string[]).includes(value);
}

/** The ids one account liked in one media kind. */
export function likedMediaIds(userId: string, kind: LikeKind): Set<string> {
	const rows = db
		.select({ mediaId: mediaLikes.mediaId })
		.from(mediaLikes)
		.where(and(eq(mediaLikes.userId, userId), eq(mediaLikes.mediaKind, kind)))
		.all();
	return new Set(rows.map((row) => row.mediaId));
}

/** Idempotent: liking twice leaves one row. */
export function likeMedia(userId: string, kind: LikeKind, mediaId: string): void {
	db.insert(mediaLikes)
		.values({ userId, mediaKind: kind, mediaId })
		.onConflictDoNothing()
		.run();
}

export function unlikeMedia(userId: string, kind: LikeKind, mediaId: string): void {
	db.delete(mediaLikes)
		.where(
			and(
				eq(mediaLikes.userId, userId),
				eq(mediaLikes.mediaKind, kind),
				eq(mediaLikes.mediaId, mediaId)
			)
		)
		.run();
}
