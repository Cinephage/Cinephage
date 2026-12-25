import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import { isAppError } from '#lib/errors/index.js';
import { parseBody } from '#lib/server/api/validate.js';
import { musicArtistService } from '#lib/server/music/MusicArtistService.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { musicFileService } from '#lib/server/music/MusicFileService.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { invalidatePageCache } from '#lib/server/music/pageCache.js';
import { updateMusicLocation } from '#lib/server/music/music-relocate.js';
import { mediaMoveService } from '#lib/server/library/MediaMoveService.js';

const patchArtistSchema = z
	.object({
		name: z.string().trim().min(1).max(300).optional(),
		sortName: z.string().trim().max(300).nullable().optional(),
		monitored: z.boolean().optional(),
		monitorAll: z.boolean().optional(),
		qualityProfileId: z.string().trim().min(1).nullable().optional(),
		rootFolderId: z.string().trim().min(1).optional(),
		moveFilesOnRootChange: z.boolean().optional(),
		folderPath: z.string().trim().min(1).max(1000).optional()
	})
	.refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update' });

/** GET /api/music/artists/[id] - one artist row as the library stores it. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const artist = musicArtistService.getArtist(event.params.id);
	if (!artist) return Response.json({ error: 'Artist not found' }, { status: 404 });

	return Response.json({ success: true, artist });
};

/**
 * PATCH /api/music/artists/[id] - the artist flag.
 *
 * Albums and tracks carry their own flags, but an unmonitored artist gates them
 * all: nothing is searched until the artist is monitored again. `monitorAll`
 * switches everything under the artist on as well.
 */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let input: z.infer<typeof patchArtistSchema>;
	try {
		input = await parseBody(event.request, patchArtistSchema);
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

	const { rootFolderId, moveFilesOnRootChange, folderPath, ...fields } = input;

	try {
		// First, so a refused folder change leaves the rest of the edit unapplied too.
		const move = await updateMusicLocation('artist', event.params.id, {
			rootFolderId,
			moveFilesOnRootChange,
			folderPath
		});
		if (
			Object.keys(fields).length > 0 &&
			!musicArtistService.updateArtist(event.params.id, fields)
		) {
			return Response.json({ error: 'Artist not found' }, { status: 404 });
		}
		if (move) await mediaMoveService.enqueueMove(move);

		return Response.json({
			success: true,
			moveQueued: Boolean(move),
			artist: musicArtistService.getArtist(event.params.id)
		});
	} catch (error) {
		if (isAppError(error)) {
			return Response.json(
				{ error: error.message, errorCode: error.code },
				{ status: error.statusCode }
			);
		}
		throw error;
	}
};

/**
 * DELETE /api/music/artists/[id] - delete every file under the artist, remove
 * it (and its albums) from the library, or both, the same pair of independent
 * choices an album delete gives.
 */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const deleteFiles = event.url.searchParams.get('deleteFiles') === 'true';
	const removeFromLibrary = event.url.searchParams.get('removeFromLibrary') === 'true';

	if (!musicArtistService.getArtist(event.params.id)) {
		return Response.json({ error: 'Artist not found' }, { status: 404 });
	}

	// Neither option is "unmatch": downloads and files stay as they are.
	if (!deleteFiles && !removeFromLibrary) {
		try {
			musicFileService.releaseArtistFiles(event.params.id);
		} catch (error) {
			if (!isAppError(error)) throw error;
			return Response.json({ error: error.message }, { status: error.statusCode });
		}
		invalidatePageCache();
		return Response.json({ success: true });
	}

	await musicAlbumService.cancelDownloadsForArtist(event.params.id);

	if (deleteFiles) {
		const albums = musicAlbumService.listAlbums({ artistId: event.params.id });
		for (const album of albums) {
			await musicFileService.removeAlbumFiles(album.id);
		}
	}

	if (removeFromLibrary) {
		const removed = musicArtistService.deleteArtist(event.params.id);
		if (!removed) return Response.json({ error: 'Artist not found' }, { status: 404 });
	}

	invalidatePageCache();
	return Response.json({ success: true });
};
