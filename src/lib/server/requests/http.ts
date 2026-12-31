import { z } from 'zod';
import { isAppError } from '#lib/errors/index.js';
import { DESIRED_QUALITIES } from '#lib/types/library.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { RequestRecord } from '#lib/server/db/schema.js';
import type { RequestProgress } from './request-progress.js';
import { RequestError, type RequesterContext } from './types.js';

const logger = createChildLogger({ module: 'RequestHttp', logDomain: 'system' });

/**
 * Builds the requester context from SvelteKit locals. Null when
 * unauthenticated. `actingUserId` captures admin impersonation.
 */
export function requesterFromLocals(locals: App.Locals): RequesterContext | null {
	if (!locals.user) return null;
	return {
		id: locals.user.id,
		role: locals.user.role === 'admin' ? 'admin' : 'user',
		actingUserId: locals.session?.impersonatedBy ?? null,
		banned: locals.user.banned ?? false
	};
}

const videoRequestSchema = z.object({
	mediaType: z.enum(['movie', 'series']),
	tmdbId: z.number().int().positive(),
	seasons: z.array(z.number().int().positive()).optional(),
	episodes: z
		.array(
			z.object({
				seasonNumber: z.number().int().positive(),
				episodeNumber: z.number().int().positive()
			})
		)
		.optional(),
	/** Quality profile to add the media with; omitted = library/default profile. */
	scoringProfileId: z.string().trim().min(1).max(100).optional(),
	/** The only resolution to download; omitted = whatever the profile allows. */
	desiredResolution: z.enum(DESIRED_QUALITIES).optional(),
	/** Write a temporary .strm on approval so the title plays while it downloads. */
	streamNow: z.boolean().optional()
});

export const createRequestSchema = z.discriminatedUnion('mediaType', [
	videoRequestSchema,
	z
		.object({
			mediaType: z.literal('music'),
			mbid: z.string().trim().min(1).max(64).optional(),
			deezerAlbumId: z
				.string()
				.regex(/^\d{1,20}$/)
				.optional()
		})
		.refine((body) => body.mbid || body.deezerAlbumId, 'An album id is required')
]);

/**
 * Explicit response DTO: everything the client type declares plus display
 * names. actingUserId / ignoreQuota / episodeCountSnapshot never cross the
 * wire - the row spread that preceded this leaked them to viewers.
 */ export function toRequestDto(
	r: RequestRecord,
	usersById: Map<string, string>,
	profilesById?: Map<string, string>,
	progressById?: Map<string, RequestProgress>
): Record<string, unknown> & { requestedByName: string | null; decidedByName: string | null } {
	return {
		id: r.id,
		mediaType: r.mediaType,
		tmdbId: r.tmdbId,
		mbid: r.mbid,
		deezerAlbumId: r.deezerAlbumId,
		albumId: r.albumId,
		title: r.title,
		posterPath: r.posterPath,
		coverUrl: r.coverUrl,
		year: r.year,
		movieId: r.movieId,
		seriesId: r.seriesId,
		status: r.status,
		derivedStatus: progressById?.get(r.id)?.derivedStatus ?? null,
		downloadProgress: progressById?.get(r.id)?.downloadProgress ?? null,
		seasons: r.seasons,
		episodes: r.episodes,
		scoringProfileId: r.scoringProfileId,
		desiredResolution: r.desiredResolution,
		maxResolution: r.maxResolution,
		streamNow: r.streamNow,
		scoringProfileName: r.scoringProfileId ? (profilesById?.get(r.scoringProfileId) ?? null) : null,
		requestedBy: r.requestedBy,
		decidedBy: r.decidedBy,
		autoApproved: r.autoApproved,
		declineReason: r.declineReason,
		failureReason: r.failureReason,
		expiresAt: r.expiresAt,
		decidedAt: r.decidedAt,
		fulfilledAt: r.fulfilledAt,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
		requestedByName: usersById.get(r.requestedBy) ?? null,
		decidedByName: r.decidedBy ? (usersById.get(r.decidedBy) ?? null) : null
	};
}

/**
 * A request of somebody else, as a non-admin may read it. An allowlist on
 * purpose: decisions, reasons, errors, the chosen profile and account ids
 * stay with the requester and admins, and so does any field added later
 * until it is listed here.
 */
export function toSharedRequestDto(
	r: RequestRecord,
	usersById: Map<string, string>,
	progressById?: Map<string, RequestProgress>
) {
	const name = usersById.get(r.requestedBy);
	return {
		id: r.id,
		mediaType: r.mediaType,
		tmdbId: r.tmdbId,
		mbid: r.mbid,
		deezerAlbumId: r.deezerAlbumId,
		albumId: r.albumId,
		title: r.title,
		posterPath: r.posterPath,
		coverUrl: r.coverUrl,
		year: r.year,
		movieId: r.movieId,
		seriesId: r.seriesId,
		status: r.status,
		// The state and the coarse number only; nothing else from the queue.
		derivedStatus: progressById?.get(r.id)?.derivedStatus ?? null,
		downloadProgress: progressById?.get(r.id)?.downloadProgress ?? null,
		seasons: r.seasons,
		episodes: r.episodes,
		scoringProfileId: null,
		desiredResolution: null,
		streamNow: false,
		scoringProfileName: null,
		requestedBy: null,
		decidedBy: null,
		autoApproved: false,
		declineReason: null,
		failureReason: null,
		expiresAt: null,
		decidedAt: r.decidedAt,
		fulfilledAt: r.fulfilledAt,
		createdAt: r.createdAt,
		updatedAt: r.updatedAt,
		// The id stands in where an account has no name; do not hand it out.
		requestedByName: name && name !== r.requestedBy ? name : null,
		decidedByName: null
	};
}

export const declineRequestSchema = z.object({
	reason: z.string().min(1).max(500)
});

export const bulkRequestSchema = z.object({
	ids: z.array(z.string().min(1)).min(1).max(50),
	action: z.enum(['approve', 'decline']),
	reason: z.string().min(1).max(500).optional()
});

/** Maps RequestError (code + context) onto the standard error envelope. */
export function toRequestErrorResponse(error: unknown): Response {
	if (error instanceof RequestError) {
		return Response.json(
			{
				success: false,
				error: error.message,
				code: error.code,
				...error.context
			},
			{ status: error.statusCode }
		);
	}
	if (isAppError(error)) {
		return Response.json({ success: false, ...error.toJSON() }, { status: error.statusCode });
	}
	// Unknown failures never leak internals to the (viewer-reachable)
	// create path; the detail stays in the server log.
	logger.error(
		{ error: error instanceof Error ? error.message : String(error) },
		'[Requests] Unhandled error surfaced to a client'
	);
	return Response.json(
		{ success: false, error: 'Request failed', code: 'internal' },
		{ status: 500 }
	);
}
