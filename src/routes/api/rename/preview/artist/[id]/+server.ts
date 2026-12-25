/**
 * Artist Rename Preview API
 *
 * GET /api/rename/preview/artist/:id
 * Returns a dry run of how all of an artist's track files would be renamed.
 */

import type { RequestHandler } from './$types';
import { musicRenameService } from '#lib/server/music/MusicRenameService.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'RenamePreviewArtistApi', logDomain: 'scans' });

export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { id } = event.params;
	if (!id) return Response.json({ error: 'Artist ID is required' }, { status: 400 });

	try {
		return Response.json({ success: true, ...musicRenameService.previewArtist(id) });
	} catch (error) {
		logger.error(
			{ artistId: id, error: error instanceof Error ? error.message : String(error) },
			'[RenamePreview API] Failed to preview artist rename'
		);
		return Response.json(
			{
				error: 'Failed to generate artist rename preview',
				details: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
