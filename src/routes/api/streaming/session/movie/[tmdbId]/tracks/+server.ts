import type { RequestHandler } from './$types';
import { getBaseUrlAsync, getSessionProxyService } from '#lib/server/streaming/index.js';
import {
	resolveMovieSession,
	sessionErrorResponse,
	wantsRefresh
} from '#lib/server/streaming/sessions/session-requests.js';

/**
 * GET /api/streaming/session/movie/{tmdbId}/tracks
 *
 * Player-facing subtitle list for a streaming session: every protocol gets the
 * same JSON shape (id, url, label, language, default/flags), and each url
 * serves WebVTT through the session proxy. DASH and direct streams have no
 * manifest place for subtitle tracks, so this is the one path that works for
 * all of them.
 */
export const GET: RequestHandler = async ({ params, request, url }) => {
	const { session, error, invalid } = await resolveMovieSession(params.tmdbId, wantsRefresh(url));
	if (invalid) {
		return sessionErrorResponse('Invalid TMDB ID', 'INVALID_PARAM', 400);
	}
	if (!session) {
		return sessionErrorResponse(error || 'No playable stream found', 'PLAYBACK_UNAVAILABLE', 503);
	}

	const baseUrl = await getBaseUrlAsync(request);
	const apiKey = url.searchParams.get('api_key') || request.headers.get('x-api-key') || undefined;
	return await getSessionProxyService().renderSessionTracks(session, baseUrl, apiKey);
};

export const OPTIONS: RequestHandler = async () => {
	return new Response(null, {
		status: 200,
		headers: {
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Methods': 'GET, OPTIONS',
			'Access-Control-Allow-Headers': 'Content-Type'
		}
	});
};
