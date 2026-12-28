/**
 * Radarr/Sonarr-compatible deletion of library files.
 *
 * Reuses Cinephage's real per-file DELETE routes (see libraryWrite.ts for why
 * this layer calls through them), so the read-only check, the recycle bin and
 * the hasFile bookkeeping stay in one place. Only an id that resolves to one
 * of our own files is ever acted on, and unlike a queue removal every refusal
 * reaches the client: it searches for a replacement next.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, movieFiles, movies, series } from '#lib/server/db/schema.js';
import { getEntityIdForArrId } from './ArrIdMappingService.js';
import type { ArrAppName } from './systemStatus.js';

// Without a root folder nobody knows where the file is. The real routes then
// only drop its record, which would pass for a deletion here.
const NO_ROOT_FOLDER = { status: 409, message: 'File has no root folder' };

/** The real route of a file, or the reason there is none. */
async function resolveFileRoute(
	appName: ArrAppName,
	arrId: number
): Promise<{ route: string } | { status: number; message: string }> {
	const isRadarr = appName === 'Radarr';
	const fileId = await getEntityIdForArrId(isRadarr ? 'movieFile' : 'episodeFile', arrId);
	if (fileId && isRadarr) {
		const file = await db
			.select({ movieId: movieFiles.movieId, rootFolderId: movies.rootFolderId })
			.from(movieFiles)
			.innerJoin(movies, eq(movieFiles.movieId, movies.id))
			.where(eq(movieFiles.id, fileId))
			.get();
		if (file && !file.rootFolderId) return NO_ROOT_FOLDER;
		if (file) return { route: `/api/library/movies/${file.movieId}/files/${fileId}` };
	} else if (fileId) {
		const file = await db
			.select({ episodeIds: episodeFiles.episodeIds, rootFolderId: series.rootFolderId })
			.from(episodeFiles)
			.innerJoin(series, eq(episodeFiles.seriesId, series.id))
			.where(eq(episodeFiles.id, fileId))
			.get();
		if (file && !file.episodeIds?.length) {
			return { status: 409, message: 'File is not linked to an episode' };
		}
		if (file && !file.rootFolderId) return NO_ROOT_FOLDER;
		if (file) return { route: `/api/library/episodes/${file.episodeIds![0]}/files/${fileId}` };
	}
	return { status: 404, message: isRadarr ? 'Movie file not found' : 'Episode file not found' };
}

/**
 * Delete files by their surrogate ids. Every id is resolved first, so an
 * unknown one deletes nothing; after that the first refusal ends the batch.
 */
export async function deleteFilesFromArr(
	fetchFn: typeof fetch,
	appName: ArrAppName,
	arrIds: number[]
): Promise<{ status: number; body: unknown }> {
	const routes: string[] = [];
	for (const arrId of new Set(arrIds)) {
		const resolved = await resolveFileRoute(appName, arrId);
		if (!('route' in resolved)) {
			return { status: resolved.status, body: { message: resolved.message } };
		}
		routes.push(resolved.route);
	}

	for (const route of routes) {
		const response = await fetchFn(route, { method: 'DELETE' });
		if (!response.ok) {
			const body = await response.json().catch(() => ({}));
			return {
				status: response.status,
				body: { message: body.error ?? body.message ?? 'Failed to delete file' }
			};
		}
	}
	return { status: 200, body: {} };
}
