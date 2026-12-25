import { getPlaybackSessionService } from './PlaybackSessionService.js';
import type { PlaybackSession } from '../types';

/** Shared request helpers for the movie/tv session launch and track routes. */

export function sessionErrorResponse(message: string, code: string, status: number): Response {
	return new Response(JSON.stringify({ error: message, code }), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

export function wantsRefresh(url: URL): boolean {
	const refresh = url.searchParams.get('refresh');
	return refresh === '1' || refresh === 'true';
}

export async function resolveMovieSession(
	tmdbId: string,
	forceRefresh: boolean
): Promise<{ session: PlaybackSession | null; error?: string; invalid?: boolean }> {
	if (!tmdbId || !/^\d+$/.test(tmdbId)) {
		return { session: null, error: undefined, invalid: true };
	}
	return getPlaybackSessionService().createOrReuseSession({
		tmdbId: parseInt(tmdbId, 10),
		type: 'movie',
		forceRefresh
	});
}

export async function resolveEpisodeSession(
	tmdbId: string,
	season: string,
	episode: string,
	forceRefresh: boolean
): Promise<{
	session: PlaybackSession | null;
	error?: string;
	invalid?: boolean;
	code?: string;
}> {
	if (!tmdbId || !season || !episode) {
		return { session: null, error: 'Missing parameters', invalid: true, code: 'MISSING_PARAM' };
	}
	if (!/^\d+$/.test(tmdbId) || !/^\d+$/.test(season) || !/^\d+$/.test(episode)) {
		return {
			session: null,
			error: 'Invalid parameter format',
			invalid: true,
			code: 'INVALID_PARAM'
		};
	}
	return getPlaybackSessionService().createOrReuseSession({
		tmdbId: parseInt(tmdbId, 10),
		type: 'tv',
		season: parseInt(season, 10),
		episode: parseInt(episode, 10),
		forceRefresh
	});
}
