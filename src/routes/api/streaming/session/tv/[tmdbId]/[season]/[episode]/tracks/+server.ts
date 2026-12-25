import type { RequestHandler } from './$types';
import { getBaseUrlAsync, getSessionProxyService } from '#lib/server/streaming/index.js';
import {
	resolveEpisodeSession,
	sessionErrorResponse,
	wantsRefresh
} from '#lib/server/streaming/sessions/session-requests.js';

/**
 * GET /api/streaming/session/tv/{tmdbId}/{season}/{episode}/tracks
 *
 * Player-facing subtitle list for a streaming episode session; see the movie
 * tracks route for the contract.
 */
export const GET: RequestHandler = async ({ params, request, url }) => {
	const { session, error, invalid, code } = await resolveEpisodeSession(
		params.tmdbId,
		params.season,
		params.episode,
		wantsRefresh(url)
	);
	if (invalid) {
		return sessionErrorResponse(error || 'Invalid parameters', code || 'INVALID_PARAM', 400);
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
