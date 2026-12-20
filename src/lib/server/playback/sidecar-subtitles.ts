/**
 * Sidecar subtitle discovery for the player: which downloaded/embedded-extracted
 * subtitle files belong to a library movie or episode file, and the media owner
 * ids the player needs to search and download subtitles for it.
 *
 * The same file-id space as playback negotiation (`movie_files` / `episode_files`
 * rows). Rows whose format is not WebVTT-convertible (ASS/SSA/binary) are left
 * out - the serving route rejects them instead of relabelling garbage as VTT.
 */

import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, movieFiles, subtitles } from '#lib/server/db/schema.js';

export interface PlaybackMediaOwner {
	movieId?: string;
	episodeId?: string;
}

export interface PlayableSidecarSubtitle {
	id: string;
	language: string;
	forced: boolean;
	hearingImpaired: boolean;
	url: string;
}

const PLAYABLE_SIDECAR_FORMATS = new Set(['srt', 'vtt', 'webvtt']);

/** Every episode id a file holds (multi-episode files carry several). */
async function episodeIdsForFile(fileId: string): Promise<string[]> {
	const row = await db
		.select({ episodeIds: episodeFiles.episodeIds })
		.from(episodeFiles)
		.where(eq(episodeFiles.id, fileId))
		.get();
	return Array.isArray(row?.episodeIds)
		? row.episodeIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
		: [];
}

/** Media owner (movie id or episode id) for a library file id. */
export async function resolvePlaybackOwner(
	kind: 'movie' | 'episode',
	fileId: string
): Promise<PlaybackMediaOwner | null> {
	if (kind === 'movie') {
		const row = await db
			.select({ movieId: movieFiles.movieId })
			.from(movieFiles)
			.where(eq(movieFiles.id, fileId))
			.get();
		return row ? { movieId: row.movieId } : null;
	}
	const episodeId = (await episodeIdsForFile(fileId))[0];
	return episodeId ? { episodeId } : null;
}

/** Downloadable/attachable subtitle files for the file's owner, in WebVTT-playable formats. */
export async function listPlayableSidecarSubtitles(
	kind: 'movie' | 'episode',
	fileId: string
): Promise<PlayableSidecarSubtitle[]> {
	let ownerFilter;
	if (kind === 'movie') {
		const owner = await resolvePlaybackOwner('movie', fileId);
		if (!owner?.movieId) return [];
		// Movie subtitles are per movie (movieFileId is optional), so take all of them.
		ownerFilter = eq(subtitles.movieId, owner.movieId);
	} else {
		const episodeIds = await episodeIdsForFile(fileId);
		if (episodeIds.length === 0) return [];
		ownerFilter = inArray(subtitles.episodeId, episodeIds);
	}
	const rows = await db
		.select({
			id: subtitles.id,
			language: subtitles.language,
			format: subtitles.format,
			isForced: subtitles.isForced,
			isHearingImpaired: subtitles.isHearingImpaired
		})
		.from(subtitles)
		.where(ownerFilter);

	return rows
		.filter((row) => PLAYABLE_SIDECAR_FORMATS.has((row.format ?? '').toLowerCase()))
		.map((row) => ({
			id: row.id,
			language: row.language,
			forced: row.isForced === true,
			hearingImpaired: row.isHearingImpaired === true,
			url: `/api/playback/subtitles/${encodeURIComponent(row.id)}`
		}));
}
