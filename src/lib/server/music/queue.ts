/**
 * Queue seed: the server's natural order for an album, artist, playlist or
 * track, turned into the same track cards everywhere else uses.
 *
 * Plexamp's `/playQueues` equivalent without server-side queue state: the
 * player owns the queue and its user edits; this endpoint only answers "in
 * what order does this source play". A playlist seed is owner-scoped.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import {
	getTrackCard,
	listTrackCardsForAlbum,
	listTrackCardsForArtist,
	type MusicTrackCard
} from './track-cards.js';
import { getPlaylistCards } from './playlists.js';
import { getDailyMix } from './mixes.js';
import { NotFoundError } from '#lib/errors/index.js';

export type QueueSourceKind = 'album' | 'artist' | 'playlist' | 'track' | 'mix';

export interface QueueSource {
	kind: QueueSourceKind;
	id: string;
	name: string;
}

export interface QueueSeed {
	source: QueueSource;
	entries: MusicTrackCard[];
}

export type QueueSeedOutcome =
	{ status: 'ok'; queue: QueueSeed } | { status: 'missing' } | { status: 'invalid-kind' };

export function getQueueSeed(kind: string, id: string, userId: string): QueueSeedOutcome {
	if (kind === 'album') {
		const row = db
			.select({ id: albums.id, title: albums.title })
			.from(albums)
			.where(eq(albums.id, id))
			.get();
		if (!row) return { status: 'missing' };
		return {
			status: 'ok',
			queue: {
				source: { kind: 'album', id: row.id, name: row.title },
				entries: listTrackCardsForAlbum(row.id)
			}
		};
	}
	if (kind === 'artist') {
		const row = db
			.select({ id: artists.id, name: artists.name })
			.from(artists)
			.where(eq(artists.id, id))
			.get();
		if (!row) return { status: 'missing' };
		return {
			status: 'ok',
			queue: {
				source: { kind: 'artist', id: row.id, name: row.name },
				entries: listTrackCardsForArtist(row.id)
			}
		};
	}
	if (kind === 'track') {
		const row = db
			.select({ id: tracks.id, title: tracks.title })
			.from(tracks)
			.where(eq(tracks.id, id))
			.get();
		const card = row ? getTrackCard(row.id) : null;
		if (!row || !card) return { status: 'missing' };
		return {
			status: 'ok',
			queue: { source: { kind: 'track', id: row.id, name: row.title }, entries: [card] }
		};
	}
	if (kind === 'mix') {
		const mix = getDailyMix(id, undefined, userId);
		if (!mix) return { status: 'missing' };
		return {
			status: 'ok',
			queue: { source: { kind: 'mix', id: mix.id, name: mix.title }, entries: mix.entries }
		};
	}
	if (kind === 'playlist') {
		try {
			const { name, entries } = getPlaylistCards(userId, id);
			return { status: 'ok', queue: { source: { kind: 'playlist', id, name }, entries } };
		} catch (error) {
			if (error instanceof NotFoundError) return { status: 'missing' };
			throw error;
		}
	}
	return { status: 'invalid-kind' };
}
