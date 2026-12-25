import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { createChildLogger } from '#lib/logging/index.js';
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

const logger = createChildLogger({ module: 'MusicAlbumsBulkApi', logDomain: 'system' });

const albumRefSchema = z
	.object({
		releaseGroupMbid: z.string().uuid().optional(),
		deezerAlbumId: z.string().trim().min(1).optional()
	})
	.refine((value) => Boolean(value.releaseGroupMbid) !== Boolean(value.deezerAlbumId), {
		message: 'Provide exactly one of releaseGroupMbid or deezerAlbumId'
	});

/** Discover's bulk-select cap: the same ceiling the movie/TV bulk routes use. */
const bulkAddAlbumsSchema = z.object({
	items: z.array(albumRefSchema).min(1).max(100),
	libraryId: z.string().optional().nullable(),
	rootFolderId: z.string().optional().nullable(),
	monitored: z.boolean().optional(),
	searchOnAdd: z.boolean().default(false),
	qualityProfileId: z.string().trim().min(1).nullable().optional()
});

/**
 * POST /api/music/albums/bulk - Discover's "add N selected albums" action.
 *
 * One request for the whole selection, settings resolved once and reused per
 * item - the same shape the movie/TV bulk-add routes answer with, so the
 * shared modal code can read `added`/`skipped`/`errors` off any of the three.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let input: z.infer<typeof bulkAddAlbumsSchema>;
	try {
		input = await parseBody(event.request, bulkAddAlbumsSchema);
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

	let libraryId: string | null;
	let rootFolderId: string | null;
	try {
		({ libraryId, rootFolderId } = await resolveMusicLibraryTarget(
			input.libraryId ?? null,
			input.rootFolderId ?? null
		));
	} catch (err) {
		if (err instanceof UnknownMusicLibraryError) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		throw err;
	}

	let added = 0;
	let skipped = 0;
	const errors: { ref: z.infer<typeof albumRefSchema>; error: string }[] = [];

	for (const ref of input.items) {
		try {
			const result = await addOneMusicAlbum(ref, {
				libraryId,
				rootFolderId,
				monitored: input.monitored,
				searchOnAdd: input.searchOnAdd,
				qualityProfileId: input.qualityProfileId ?? null
			});
			if (result.created) added += 1;
			else skipped += 1;
		} catch (err) {
			const message =
				err instanceof AddAlbumValidationError
					? err.message
					: err instanceof MusicBrainzError
						? err.message
						: err instanceof CatalogAlbumError
							? err.message
							: err instanceof Error
								? err.message
								: 'Failed to add album';
			logger.warn({ err: message, ref }, '[MusicAlbumsBulk] one item failed');
			errors.push({ ref, error: message });
		}
	}

	if (added > 0) invalidatePageCache();

	return Response.json({ success: true, added, skipped, errors });
};
