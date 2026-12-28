import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { PlaylistError } from '#lib/server/music/playlists/errors.js';
import { mirrorPlaylistJob } from '#lib/server/music/playlists/jobs.js';

/**
 * POST /api/music/playlists/jobs/[id]/mirror - save a finished import's source
 * playlist as one of the user's playlists, in source order, with only the
 * entries that mapped to a library track.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const mirror = await mirrorPlaylistJob(event.params.id, event.locals.user!.id);
		return Response.json({ success: true, mirror });
	} catch (err) {
		if (err instanceof PlaylistError) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		throw err;
	}
};
