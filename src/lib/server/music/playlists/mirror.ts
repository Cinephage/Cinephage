/**
 * Saving an imported playlist as a real server playlist.
 *
 * Acquisition resolves songs to albums; the player's playlists are track
 * lists. A mirrored playlist keeps the original entry order, each entry linked
 * to the exact track its album holds. An entry with no confident track is left
 * out and reported, never guessed: the album may not have been imported, or
 * the song may never have matched an album at all.
 */
import { asc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { tracks } from '#lib/server/db/schema.js';
import { coreTitle, normalizeForMatch } from '../track-matching.js';
import { createPlaylist } from '../playlists.js';

/** One playlist entry in the source's order, linked to the album it landed on. */
export interface PlaylistMirrorEntry {
	title: string;
	artist: string | null;
	/** Candidate key: release-group mbid or `deezer:<id>`; null when unmatched or ambiguous. */
	releaseGroupMbid: string | null;
}

export type PlaylistMirrorMissReason =
	'unmatched' | 'missing-album' | 'missing-track' | 'ambiguous';

export interface PlaylistMirrorMiss {
	title: string;
	artist: string | null;
	reason: PlaylistMirrorMissReason;
}

export interface PlaylistMirrorResult {
	/** Null when no entry mapped to a library track; an empty playlist is not created. */
	playlistId: string | null;
	name: string;
	added: number;
	total: number;
	missed: PlaylistMirrorMiss[];
}

export interface PlaylistMirrorInput {
	userId: string;
	name: string;
	description: string | null;
	entries: PlaylistMirrorEntry[];
	albumIdFor: (releaseGroupMbid: string) => string | null;
}

function albumTracks(albumId: string): Array<{ id: string; title: string }> {
	return db
		.select({ id: tracks.id, title: tracks.title })
		.from(tracks)
		.where(eq(tracks.albumId, albumId))
		.orderBy(asc(tracks.position), asc(tracks.trackNumber), asc(tracks.id))
		.all();
}

function pickTrack(
	entries: Array<{ id: string; title: string }>,
	title: string
): { trackId: string | null; reason?: PlaylistMirrorMissReason } {
	const wanted = normalizeForMatch(title);
	if (!wanted) return { trackId: null, reason: 'missing-track' };
	const exact = entries.filter((track) => normalizeForMatch(track.title) === wanted);
	if (exact.length === 1) return { trackId: exact[0].id };
	if (exact.length > 1) return { trackId: null, reason: 'ambiguous' };
	const wantedCore = normalizeForMatch(coreTitle(title));
	const byCore = entries.filter(
		(track) => normalizeForMatch(coreTitle(track.title)) === wantedCore
	);
	if (byCore.length === 1) return { trackId: byCore[0].id };
	return { trackId: null, reason: byCore.length > 1 ? 'ambiguous' : 'missing-track' };
}

/**
 * Map the source order to library tracks and create the owner's playlist.
 * Duplicate entries that land on the same track are kept once.
 */
export function mirrorPlaylist(input: PlaylistMirrorInput): PlaylistMirrorResult {
	const trackIds: string[] = [];
	const seen = new Set<string>();
	const missed: PlaylistMirrorMiss[] = [];
	const cache = new Map<string, Array<{ id: string; title: string }>>();

	for (const entry of input.entries) {
		const base = { title: entry.title, artist: entry.artist };
		if (!entry.releaseGroupMbid) {
			missed.push({ ...base, reason: 'unmatched' });
			continue;
		}
		const albumId = input.albumIdFor(entry.releaseGroupMbid);
		if (!albumId) {
			missed.push({ ...base, reason: 'missing-album' });
			continue;
		}
		let list = cache.get(albumId);
		if (!list) {
			list = albumTracks(albumId);
			cache.set(albumId, list);
		}
		const pick = pickTrack(list, entry.title);
		if (!pick.trackId) {
			missed.push({ ...base, reason: pick.reason ?? 'missing-track' });
			continue;
		}
		if (seen.has(pick.trackId)) continue;
		seen.add(pick.trackId);
		trackIds.push(pick.trackId);
	}

	if (trackIds.length === 0) {
		return { playlistId: null, name: input.name, added: 0, total: input.entries.length, missed };
	}
	const playlist = createPlaylist(input.userId, {
		name: input.name,
		description: input.description,
		trackIds
	});
	return {
		playlistId: playlist.id,
		name: playlist.name,
		added: playlist.items.length,
		total: input.entries.length,
		missed
	};
}
