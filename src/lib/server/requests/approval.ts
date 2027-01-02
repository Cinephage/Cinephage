import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import {
	libraries,
	libraryRootFolders,
	movies,
	rootFolders,
	series,
	type RequestRecord
} from '#lib/server/db/schema.js';
import { DESIRED_QUALITIES, isAboveResolution } from '#lib/types/library.js';
import { RequestError } from './types.js';

const id = z.string().trim().min(1).max(100);
export const approvalSchema = z.strictObject({
	settings: z
		.strictObject({
			existingId: id.nullable(),
			rootFolderId: id,
			scoringProfileId: id,
			desiredResolution: z.union([z.enum(DESIRED_QUALITIES), z.literal('keep')]).nullable()
		})
		.optional()
});
export type ApprovalSettings = NonNullable<z.infer<typeof approvalSchema>['settings']>;

/** Read only. Resolving ownership through the add service can create library assignments. */
export function approvalContext(request: RequestRecord) {
	if (request.status !== 'pending' || request.mediaType === 'music' || request.tmdbId === null) {
		throw new RequestError('invalid_status', 'Only pending video requests can be edited', 409);
	}
	const movie = request.mediaType === 'movie';
	const existing = movie
		? db
				.select({
					id: movies.id,
					rootFolderId: movies.rootFolderId,
					scoringProfileId: movies.scoringProfileId,
					maxResolution: movies.maxResolution,
					desiredQualities: movies.desiredQualities
				})
				.from(movies)
				.where(eq(movies.tmdbId, request.tmdbId))
				.get()
		: db
				.select({
					id: series.id,
					rootFolderId: series.rootFolderId,
					scoringProfileId: series.scoringProfileId,
					maxResolution: series.maxResolution,
					desiredResolution: series.desiredResolution
				})
				.from(series)
				.where(eq(series.tmdbId, request.tmdbId))
				.get();
	const resolution = existing
		? 'desiredResolution' in existing
			? existing.desiredResolution
			: null
		: request.desiredResolution;
	const qualities =
		existing && 'desiredQualities' in existing
			? (existing.desiredQualities ?? [])
			: resolution
				? [resolution]
				: [];
	const maxResolution = isAboveResolution(request.maxResolution, existing?.maxResolution)
		? (existing?.maxResolution ?? null)
		: (request.maxResolution ?? existing?.maxResolution ?? null);
	const folders = db
		.select({
			id: rootFolders.id,
			name: rootFolders.name,
			path: rootFolders.path,
			qualityProfileId: libraries.qualityProfileId
		})
		.from(rootFolders)
		.leftJoin(libraryRootFolders, eq(libraryRootFolders.rootFolderId, rootFolders.id))
		.leftJoin(libraries, eq(libraries.id, libraryRootFolders.libraryId))
		.where(
			and(
				eq(rootFolders.mediaType, movie ? 'movie' : 'tv'),
				eq(rootFolders.readOnly, false),
				existing ? eq(rootFolders.id, existing.rootFolderId ?? '') : undefined
			)
		)
		.all();
	return { existing, qualities, maxResolution, folders };
}
