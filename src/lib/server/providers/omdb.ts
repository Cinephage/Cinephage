/**
 * OMDb client - IMDb season/episode numbering.
 *
 * IMDb has no free API; OMDb serves IMDb's data behind a personal key (a free
 * tier of 1,000 requests a day, larger tiers through its Patreon). Cinephage
 * only reads how IMDb numbers a show's seasons and episodes, for the optional
 * 'imdb' series ordering. OMDb data is CC BY-NC 4.0.
 *
 * The key travels in the query string (OMDb's only auth), so request URLs are
 * never logged.
 */

import { eq } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { decryptSettingValue } from '#lib/server/settings/secretSettings.js';
import type { ProviderEpisode } from './types.js';

const logger = createChildLogger({ module: 'OmdbClient', logDomain: 'system' });

export const OMDB_API_KEY_SETTING = 'omdb_api_key';

const BASE = 'https://www.omdbapi.com/';
const REQUEST_TIMEOUT_MS = 15_000;
/** Guards against a corrupt totalSeasons; no real show comes close. */
const MAX_SEASONS = 100;

/** OMDb could not be asked (no key, key refused, quota, network): not an answer. */
export class OmdbUnavailableError extends Error {}

interface OmdbResponse {
	Response?: 'True' | 'False';
	Error?: string;
}

interface OmdbSeriesResponse extends OmdbResponse {
	totalSeasons?: string;
}

interface OmdbSeasonResponse extends OmdbResponse {
	Episodes?: Array<{ Episode?: string; Released?: string }>;
}

async function readApiKey(): Promise<string | null> {
	const row = await db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, OMDB_API_KEY_SETTING))
		.get();
	if (!row?.value) return null;
	return decryptSettingValue(OMDB_API_KEY_SETTING, row.value);
}

export async function isOmdbConfigured(): Promise<boolean> {
	return Boolean(await readApiKey());
}

/**
 * OMDb answers every request with HTTP 200 and says what went wrong in
 * `Error`. "Not found" errors mean the title has no such data (null); a
 * refused key or an exhausted quota mean OMDb could not be asked (throw).
 */
function isNotFoundError(message: string | undefined): boolean {
	return /not found|incorrect imdb id/i.test(message ?? '');
}

async function omdbGet<T extends OmdbResponse>(
	apiKey: string,
	params: Record<string, string>
): Promise<T | null> {
	const query = new URLSearchParams({ apikey: apiKey, ...params });
	let response: Response;
	try {
		response = await fetch(`${BASE}?${query.toString()}`, {
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	} catch (error) {
		throw new OmdbUnavailableError(
			`OMDb request failed: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	if (!response.ok) {
		throw new OmdbUnavailableError(`OMDb returned HTTP ${response.status}`);
	}
	const payload = (await response.json()) as T;
	if (payload.Response === 'False') {
		if (isNotFoundError(payload.Error)) return null;
		throw new OmdbUnavailableError(`OMDb refused the request: ${payload.Error ?? 'unknown error'}`);
	}
	return payload;
}

function parsePositiveInt(value: string | undefined): number | null {
	if (!value || !/^\d+$/.test(value)) return null;
	const parsed = Number(value);
	return parsed > 0 ? parsed : null;
}

/** OMDb writes dates as YYYY-MM-DD or 'N/A'. */
function parseReleased(value: string | undefined): string | null {
	return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

/**
 * Regular episodes of a series in IMDb's numbering. Null when OMDb has no
 * such series; throws {@link OmdbUnavailableError} when OMDb cannot be asked.
 */
export async function getOmdbEpisodes(imdbId: string): Promise<ProviderEpisode[] | null> {
	const apiKey = await readApiKey();
	if (!apiKey) throw new OmdbUnavailableError('OMDb is not configured');

	const show = await omdbGet<OmdbSeriesResponse>(apiKey, { i: imdbId, type: 'series' });
	if (!show) return null;

	const totalSeasons = Math.min(parsePositiveInt(show.totalSeasons) ?? 0, MAX_SEASONS);
	if (totalSeasons === 0) {
		logger.debug({ imdbId }, '[Omdb] Series has no seasons');
		return null;
	}

	const episodes: ProviderEpisode[] = [];
	for (let seasonNumber = 1; seasonNumber <= totalSeasons; seasonNumber++) {
		// A season missing in the middle would shift every later episode; the
		// caller must treat a partial answer as no answer.
		const season = await omdbGet<OmdbSeasonResponse>(apiKey, {
			i: imdbId,
			Season: String(seasonNumber)
		});
		if (!season) {
			throw new OmdbUnavailableError(`OMDb has no data for season ${seasonNumber} of ${imdbId}`);
		}
		for (const ep of season.Episodes ?? []) {
			const episodeNumber = parsePositiveInt(ep.Episode);
			if (episodeNumber === null) continue;
			episodes.push({ seasonNumber, episodeNumber, airDate: parseReleased(ep.Released) });
		}
	}
	return episodes;
}
