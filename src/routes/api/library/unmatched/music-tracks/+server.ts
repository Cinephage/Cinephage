import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { listCandidateTracks } from '#lib/server/music/candidate-tracks.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'UnmatchedMusicTracksApi', logDomain: 'scans' });

/**
 * GET /api/library/unmatched/music-tracks - the tracklist of a match candidate,
 * for the track picker. Exactly one of albumId, deezerAlbumId or
 * releaseGroupMbid. Nothing is added to the library.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const query = event.url.searchParams;
	try {
		const tracks = await listCandidateTracks({
			albumId: query.get('albumId'),
			deezerAlbumId: query.get('deezerAlbumId'),
			releaseGroupMbid: query.get('releaseGroupMbid')
		});
		return Response.json({ success: true, tracks });
	} catch (error) {
		logger.error(
			'[API] Could not load a candidate tracklist',
			error instanceof Error ? error : undefined
		);
		return Response.json({ success: false, error: 'Could not load tracks' }, { status: 502 });
	}
};
