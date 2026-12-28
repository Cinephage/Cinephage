import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getMusicHome } from '#lib/server/music/home.js';

/**
 * GET /api/music/home - the signed-in user’s music home: library counts, a
 * featured album (a recent play or the album of the day) and the shelves.
 *
 * Viewer-readable: every shelf is either the shared library or the signed-in
 * user's own listening state.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	return Response.json({ success: true, ...getMusicHome(event.locals.user!.id) });
};
