/**
 * TVmaze client - show lookup and episode numbering.
 *
 * TVmaze needs no API key and numbers seasons the way the show was released
 * (Lupin's Netflix "Parts" are seasons 1-4 there, as on IMDb), which TMDB's
 * default split sometimes disagrees with. Identity and metadata stay TMDB's;
 * this client only reads the season/episode numbering of a show.
 */

import { createChildLogger } from '#lib/logging/index.js';
import type { ProviderEpisode } from './types.js';

const logger = createChildLogger({ module: 'TvmazeClient', logDomain: 'system' });

const BASE = 'https://api.tvmaze.com';
const REQUEST_TIMEOUT_MS = 15_000;

interface TvmazeShow {
	id: number;
	name: string;
}

interface TvmazeEpisode {
	season: number;
	number: number | null;
	airdate?: string | null;
	type?: string;
}

/** Thrown for anything other than a clean "not found": the caller must not treat it as absence. */
export class TvmazeUnavailableError extends Error {}

async function getJson<T>(path: string): Promise<T | null> {
	let response: Response;
	try {
		response = await fetch(`${BASE}${path}`, {
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		throw new TvmazeUnavailableError(
			`TVmaze request failed: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	if (response.status === 404) return null;
	if (!response.ok) {
		throw new TvmazeUnavailableError(`TVmaze returned HTTP ${response.status}`);
	}
	return (await response.json()) as T;
}

/**
 * TVmaze show id for a series, looked up by TVDB id first and IMDb id second.
 * Returns null when TVmaze does not know the show; throws when TVmaze cannot
 * be reached.
 */
export async function lookupTvmazeShowId(ids: {
	tvdbId?: number | null;
	imdbId?: string | null;
}): Promise<number | null> {
	const lookups: string[] = [];
	if (ids.tvdbId) lookups.push(`thetvdb=${encodeURIComponent(String(ids.tvdbId))}`);
	if (ids.imdbId) lookups.push(`imdb=${encodeURIComponent(ids.imdbId)}`);

	for (const query of lookups) {
		const show = await getJson<TvmazeShow>(`/lookup/shows?${query}`);
		if (show?.id) return show.id;
	}
	logger.debug({ ...ids }, '[Tvmaze] No show found for external ids');
	return null;
}

/**
 * Regular episodes of a TVmaze show (specials excluded), in TVmaze numbering.
 * Returns null when the show does not exist; throws when TVmaze is unreachable.
 */
export async function getTvmazeEpisodes(showId: number): Promise<ProviderEpisode[] | null> {
	const episodes = await getJson<TvmazeEpisode[]>(`/shows/${showId}/episodes`);
	if (!episodes) return null;
	return episodes
		.filter(
			(ep) =>
				ep.season > 0 &&
				typeof ep.number === 'number' &&
				ep.number > 0 &&
				(ep.type === undefined || ep.type === 'regular')
		)
		.map((ep) => ({
			seasonNumber: ep.season,
			episodeNumber: ep.number as number,
			airDate: ep.airdate || null
		}));
}
