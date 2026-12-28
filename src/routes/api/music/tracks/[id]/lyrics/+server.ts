import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getTrackLyrics } from '#lib/server/music/lyrics.js';

/** GET /api/music/tracks/[id]/lyrics - cached lyrics (LRCLIB) for one track. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const outcome = await getTrackLyrics(event.params.id);
	if (outcome.status === 'missing') {
		return Response.json({ error: 'Track not found' }, { status: 404 });
	}
	if (outcome.status === 'unavailable') {
		return Response.json({ error: outcome.detail }, { status: 503 });
	}
	return Response.json({ success: true, lyrics: outcome.lyrics });
};
