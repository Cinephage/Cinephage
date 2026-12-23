import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { isAppError } from '#lib/errors/index.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { musicFileService } from '#lib/server/music/MusicFileService.js';
import { invalidatePageCache } from '#lib/server/music/pageCache.js';
import { updateMusicLocation } from '#lib/server/music/music-relocate.js';
import { mediaMoveService } from '#lib/server/library/MediaMoveService.js';

const patchAlbumSchema = z
	.object({
		monitored: z.boolean().optional(),
		qualityProfileId: z.string().trim().min(1).nullable().optional(),
		title: z.string().trim().min(1).max(300).optional(),
		year: z.number().int().min(1900).max(2100).nullable().optional(),
		primaryType: z.string().trim().max(50).nullable().optional(),
		labelName: z.string().trim().max(200).nullable().optional(),
		catalogNumber: z.string().trim().max(100).nullable().optional(),
		barcode: z.string().trim().max(64).nullable().optional(),
		country: z.string().trim().max(100).nullable().optional(),
		rootFolderId: z.string().trim().min(1).optional(),
		moveFilesOnRootChange: z.boolean().optional(),
		folderPath: z.string().trim().min(1).max(1000).optional()
	})
	.refine((value) => Object.keys(value).length > 0, {
		message: 'Nothing to update'
	});

/** GET /api/music/albums/[id] - one album with its tracklist. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const album = musicAlbumService.getAlbum(event.params.id);
	if (!album) return Response.json({ error: 'Album not found' }, { status: 404 });

	return Response.json({ success: true, album });
};

/**
 * PATCH /api/music/albums/[id] - the album's own toggle.
 *
 * Monitoring belongs to the album because acquisition does: the album is the
 * unit that searches, grabs and imports, exactly like a movie. The artist's
 * flag only decides which albums a future discography refresh keeps.
 */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let input: z.infer<typeof patchAlbumSchema>;
	try {
		input = await parseBody(event.request, patchAlbumSchema);
	} catch (err) {
		return Response.json(
			{ error: 'Invalid request', details: err instanceof Error ? err.message : String(err) },
			{ status: 400 }
		);
	}

	const { rootFolderId, moveFilesOnRootChange, folderPath, ...fields } = input;

	try {
		// First, so a refused folder change leaves the rest of the edit unapplied too.
		const move = await updateMusicLocation('album', event.params.id, {
			rootFolderId,
			moveFilesOnRootChange,
			folderPath
		});
		if (Object.keys(fields).length > 0 && !musicAlbumService.patchAlbum(event.params.id, fields)) {
			return Response.json({ error: 'Album not found' }, { status: 404 });
		}
		if (move) await mediaMoveService.enqueueMove(move);

		return Response.json({
			success: true,
			moveQueued: Boolean(move),
			album: musicAlbumService.getAlbum(event.params.id)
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
 * DELETE /api/music/albums/[id] - delete the album's files, remove it from
 * the library, or both, the same pair of independent choices a movie/series
 * delete gives.
 */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const deleteFiles = event.url.searchParams.get('deleteFiles') === 'true';
	const removeFromLibrary = event.url.searchParams.get('removeFromLibrary') === 'true';

	if (!musicAlbumService.getAlbum(event.params.id)) {
		return Response.json({ error: 'Album not found' }, { status: 404 });
	}

	// Neither option is "unmatch": downloads and files stay as they are.
	if (!deleteFiles && !removeFromLibrary) {
		try {
			musicFileService.releaseAlbumFiles(event.params.id);
		} catch (error) {
			if (!isAppError(error)) throw error;
			return Response.json({ error: error.message }, { status: error.statusCode });
		}
		invalidatePageCache();
		return Response.json({ success: true });
	}

	await musicAlbumService.cancelDownloadsForAlbum(event.params.id);

	if (deleteFiles) {
		await musicFileService.removeAlbumFiles(event.params.id);
	}

	if (removeFromLibrary) {
		const removed = musicAlbumService.deleteAlbum(event.params.id);
		if (!removed) return Response.json({ error: 'Album not found' }, { status: 404 });
	}

	invalidatePageCache();
	return Response.json({ success: true });
};
