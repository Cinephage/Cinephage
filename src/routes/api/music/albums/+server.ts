import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { createChildLogger } from '#lib/logging/index.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { MusicBrainzError } from '#lib/server/music/musicbrainz.js';
import { CatalogAlbumError } from '#lib/server/music/deezerCatalogAlbum.js';
import { invalidatePageCache } from '#lib/server/music/pageCache.js';
import {
	addOneMusicAlbum,
	resolveMusicLibraryTarget,
	AddAlbumValidationError,
	UnknownMusicLibraryError
} from '#lib/server/music/addAlbum.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'MusicAlbumsApi', logDomain: 'system' });

const addAlbumSchema = z
	.object({
		/** The release group (the work) picked from a MusicBrainz search result. */
		releaseGroupMbid: z.string().uuid().optional(),
		/** A specific edition; omitted means "pick the primary one". Only with releaseGroupMbid. */
		releaseMbid: z.string().uuid().optional().nullable(),
		/**
		 * A Deezer album id, when the caller already knows it and does not need
		 * MusicBrainz identity - a Discover card, say. Skips MusicBrainz entirely:
		 * the catalog is the record, same as a playlist row it cannot place there.
		 */
		deezerAlbumId: z.string().trim().min(1).optional(),
		libraryId: z.string().optional().nullable(),
		rootFolderId: z.string().optional().nullable(),
		monitored: z.boolean().optional(),
		/** Search the indexers as soon as the album is stored. */
		searchOnAdd: z.boolean().default(false),
		/** The album's own ladder; null inherits the artist/library/default. */
		qualityProfileId: z.string().trim().min(1).nullable().optional()
	})
	.refine((value) => Boolean(value.releaseGroupMbid) !== Boolean(value.deezerAlbumId), {
		message: 'Provide exactly one of releaseGroupMbid or deezerAlbumId'
	});

const listQuerySchema = z.object({
	q: z.string().trim().max(200).optional(),
	file: z.enum(['all', 'downloaded', 'missing']).default('all'),
	monitor: z.enum(['all', 'monitored', 'unmonitored']).default('all'),
	libraryId: z.string().trim().min(1).optional(),
	quality: z.string().trim().min(1).optional(),
	release: z.enum(['Album', 'EP', 'Single']).optional(),
	/** One artist's discography (the player's artist page). */
	artistId: z.string().trim().min(1).optional(),
	sort: z
		.enum([
			'artist-asc',
			'title-asc',
			'year-desc',
			'year-asc',
			'tracks-desc',
			'size-desc',
			'size-asc'
		])
		.default('artist-asc'),
	offset: z.coerce.number().int().min(0).default(0),
	limit: z.coerce.number().int().min(1).max(180).default(90),
	/** `1` answers with the matching ids only, for select-all and monitor-all. */
	idsOnly: z.literal('1').optional()
});

/**
 * GET /api/music/albums - the Albums tab, one window at a time.
 *
 * The list's bulk actions need the whole filtered shelf, not only the rows the
 * reader has scrolled to, so `idsOnly=1` runs the same filters and returns ids.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const parsed = listQuerySchema.safeParse(Object.fromEntries(event.url.searchParams));
	if (!parsed.success) {
		return Response.json({ error: 'Invalid query' }, { status: 400 });
	}

	const { idsOnly, offset, limit, sort, ...query } = parsed.data;
	const filters = { ...query, hidden: hiddenLibrariesFor(event.locals.user) };
	if (idsOnly) {
		const ids = musicAlbumService.listAlbumIds(filters);
		return Response.json({ success: true, ids, total: ids.length });
	}

	const { rows, total } = musicAlbumService.listAlbumsPage({ ...filters, sort, offset, limit });
	return Response.json({
		success: true,
		albums: rows,
		total,
		hasMore: offset + rows.length < total
	});
};

/**
 * POST /api/music/albums - add one album.
 *
 * Two references, same rule: the edition and its tracklist (MusicBrainz) or the
 * catalog's own album and tracklist (Deezer) are fetched here rather than
 * trusted from the client, so a stale or hand-edited search result cannot
 * write a tracklist. Idempotent: re-adding an album returns the existing row
 * with `created: false`.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let input: z.infer<typeof addAlbumSchema>;
	try {
		input = await parseBody(event.request, addAlbumSchema);
	} catch (err) {
		return Response.json(
			{ error: 'Invalid request', details: err instanceof Error ? err.message : String(err) },
			{ status: 400 }
		);
	}

	try {
		// Fail before the MusicBrainz round trips: a bad profile id is a client
		// mistake, not something to discover after two network calls.
		if (input.qualityProfileId && !musicProfileService.get(input.qualityProfileId)) {
			return Response.json(
				{ error: `Unknown music quality profile: ${input.qualityProfileId}` },
				{ status: 400 }
			);
		}

		const { libraryId, rootFolderId } = await resolveMusicLibraryTarget(
			input.libraryId ?? null,
			input.rootFolderId ?? null
		);

		const result = await addOneMusicAlbum(
			{
				releaseGroupMbid: input.releaseGroupMbid,
				releaseMbid: input.releaseMbid,
				deezerAlbumId: input.deezerAlbumId
			},
			{
				libraryId,
				rootFolderId,
				monitored: input.monitored,
				searchOnAdd: input.searchOnAdd,
				qualityProfileId: input.qualityProfileId ?? null
			}
		);

		if (result.created) invalidatePageCache();

		return Response.json(
			{ success: true, created: result.created, albumId: result.albumId, album: result.album },
			{ status: result.created ? 201 : 200 }
		);
	} catch (err) {
		if (err instanceof UnknownMusicLibraryError) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		if (err instanceof AddAlbumValidationError) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		if (err instanceof MusicBrainzError) {
			logger.warn(
				{ err: err.message, status: err.status, retryable: err.retryable },
				'[MusicAlbums] MusicBrainz failed while adding an album'
			);
			return Response.json(
				{ error: 'MusicBrainz request failed', details: err.message, retryable: err.retryable },
				{ status: err.status === 404 ? 404 : 502 }
			);
		}
		if (err instanceof CatalogAlbumError) {
			logger.warn({ err: err.message, status: err.status }, '[MusicAlbums] catalog add failed');
			return Response.json(
				{ error: 'Deezer request failed', details: err.message },
				{ status: err.status }
			);
		}
		logger.error(
			{ err: err instanceof Error ? err.message : String(err) },
			'[MusicAlbums] add failed'
		);
		return Response.json(
			{
				error: 'Could not add the album',
				details: err instanceof Error ? err.message : String(err)
			},
			{ status: 500 }
		);
	}
};

const bulkUpdateSchema = z
	.object({
		ids: z.array(z.string().min(1)).min(1).max(500),
		monitored: z.boolean().optional(),
		/** null clears the album's own choice (inherit the artist/library/default). */
		qualityProfileId: z.string().trim().min(1).nullable().optional()
	})
	.refine((value) => value.monitored !== undefined || value.qualityProfileId !== undefined, {
		message: 'Nothing to update'
	});

/**
 * PATCH /api/music/albums - the list page's bulk actions.
 *
 * One request for a whole filtered shelf: the library toolbar acts on what the
 * user is looking at, and a loop of per-album PATCHes would be N round trips
 * with no atomicity between them.
 */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let input: z.infer<typeof bulkUpdateSchema>;
	try {
		input = await parseBody(event.request, bulkUpdateSchema);
	} catch (err) {
		return Response.json(
			{ error: 'Invalid request', details: err instanceof Error ? err.message : String(err) },
			{ status: 400 }
		);
	}

	if (input.qualityProfileId && !musicProfileService.get(input.qualityProfileId)) {
		return Response.json(
			{ error: `Unknown music quality profile: ${input.qualityProfileId}` },
			{ status: 400 }
		);
	}

	let updated = 0;
	for (const id of input.ids) {
		const changed =
			input.monitored !== undefined ? musicAlbumService.setMonitored(id, input.monitored) : false;
		const profileChanged =
			input.qualityProfileId !== undefined
				? musicAlbumService.setQualityProfile(id, input.qualityProfileId)
				: false;
		if (changed || profileChanged) updated += 1;
	}

	return Response.json({ success: true, updated, requested: input.ids.length });
};
