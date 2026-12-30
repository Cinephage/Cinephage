/**
 * Radarr/Sonarr-compatible add/update/delete for movie and series.
 *
 * "Request" action a Radarr/Sonarr client performs - GET/lookup alone lets a client connect and
 * browse, but POST is what turns a request into something added to the
 * library. Reuses Cinephage's real add/update/delete routes
 * (`/api/library/movies`, `/api/library/series`) via SvelteKit's internal
 * `event.fetch`, the same reuse-over-reimplement pattern release.ts uses
 * for search/grab - so this goes through the exact same validation, TMDB
 * fetch, folder naming, and search-trigger logic the Cinephage UI's own
 * "Add to Library" flow uses, not a parallel reimplementation of it.
 *
 * Field set confirmed against MovieResource/AddMovieOptions and
 * SeriesResource/AddSeriesOptions in Radarr/Sonarr's actual openapi.json.
 */

import { and, eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, rootFolders, seasons } from '#lib/server/db/schema.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { getEntityIdForArrId, getOrAssignArrId } from './ArrIdMappingService.js';
import { buildMovieByArrId } from './movies.js';
import { buildSeriesByArrId } from './series.js';
import { isSeasonMonitored } from './seriesShape.js';
import { tmdb } from '#lib/server/tmdb.js';

type FetchFn = typeof fetch;

interface WriteResult {
	ok: boolean;
	status: number;
	body: unknown;
}

const VALID_MIN_AVAILABILITY = new Set(['announced', 'inCinemas', 'released']);
// Real Sonarr's MonitorTypes enum has more values (unknown, latestSeason,
// monitorSpecials, unmonitorSpecials, skip) than Cinephage's monitorType -
// only forward ones both sides understand, let the real endpoint's own
// default ('all') cover the rest.
const VALID_MONITOR_TYPES = new Set([
	'all',
	'future',
	'missing',
	'existing',
	'firstSeason',
	'lastSeason',
	'recent',
	'pilot',
	'none'
]);
const VALID_SERIES_TYPES = new Set(['standard', 'anime', 'daily']);
// MonitorTypes values with no rule of their own. With these, and with no
// `addOptions.monitor` at all (what Seerr sends), real Sonarr applies the
// `seasons[].monitored` flags of the request
// (EpisodeMonitoredService.SetEpisodeMonitoredStatus). Any other value is
// mapped to a monitor type as before and the flags are not read.
const SEASON_FLAG_MONITOR_TYPES = new Set(['unknown', 'skip']);

interface SeasonSelection {
	seasonNumber: number;
	monitored: boolean;
}

/**
 * Per-season monitoring flags of a SeriesResource body, one entry per
 * season number (the last one wins when a number is listed twice). Entries
 * that are not a season number with a flag are dropped, so a malformed list
 * degrades to "no selection" instead of failing the request or
 * unmonitoring seasons by accident.
 */
function readSeasonSelection(rawSeasons: unknown): SeasonSelection[] {
	if (!Array.isArray(rawSeasons)) return [];

	const selection = new Map<number, boolean>();
	for (const entry of rawSeasons) {
		if (!entry || typeof entry !== 'object') continue;
		const { seasonNumber, monitored } = entry as Record<string, unknown>;
		if (typeof seasonNumber !== 'number' || !Number.isInteger(seasonNumber) || seasonNumber < 0) {
			continue;
		}
		if (typeof monitored !== 'boolean') continue;
		selection.set(seasonNumber, monitored);
	}
	return [...selection].map(([seasonNumber, monitored]) => ({ seasonNumber, monitored }));
}

async function resolveRootFolderId(rootFolderPath: unknown): Promise<string | undefined> {
	if (typeof rootFolderPath !== 'string' || !rootFolderPath) return undefined;
	const [row] = await db
		.select({ id: rootFolders.id })
		.from(rootFolders)
		.where(eq(rootFolders.path, rootFolderPath))
		.limit(1);
	return row?.id;
}

async function resolveScoringProfileId(qualityProfileArrId: unknown): Promise<string | undefined> {
	if (typeof qualityProfileArrId !== 'number') return undefined;
	return getEntityIdForArrId('qualityProfile', qualityProfileArrId);
}

/** POST /movie - add a movie to the library. */
export async function addMovieFromArr(fetchFn: FetchFn, rawBody: Record<string, unknown>) {
	const tmdbId = rawBody.tmdbId as number | undefined;
	if (!tmdbId) {
		return { ok: false, status: 400, body: { message: 'tmdbId is required' } };
	}

	const rootFolderId = await resolveRootFolderId(rawBody.rootFolderPath);
	if (!rootFolderId) {
		return {
			ok: false,
			status: 400,
			body: { message: `No root folder configured for path: ${rawBody.rootFolderPath}` }
		};
	}

	const scoringProfileId = await resolveScoringProfileId(rawBody.qualityProfileId);
	const addOptions = (rawBody.addOptions ?? {}) as { searchForMovie?: boolean };
	const minimumAvailability = VALID_MIN_AVAILABILITY.has(rawBody.minimumAvailability as string)
		? (rawBody.minimumAvailability as string)
		: undefined;

	const payload: Record<string, unknown> = {
		tmdbId,
		rootFolderId,
		monitored: typeof rawBody.monitored === 'boolean' ? rawBody.monitored : true,
		searchOnAdd: addOptions.searchForMovie ?? false
	};
	if (scoringProfileId) payload.scoringProfileId = scoringProfileId;
	if (minimumAvailability) payload.minimumAvailability = minimumAvailability;

	const response = await fetchFn('/api/library/movies', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to add movie' }
		};
	}

	const movieId = responseBody.movie?.id as string | undefined;
	if (!movieId) return { ok: true, status: 201, body: responseBody };

	const arrId = await getOrAssignArrId('movie', movieId);
	return { ok: true, status: 201, body: await buildMovieByArrId(arrId) };
}

/** POST /series - add a series to the library. */
export async function addSeriesFromArr(fetchFn: FetchFn, rawBody: Record<string, unknown>) {
	let tmdbId = rawBody.tmdbId as number | undefined;

	// Real Sonarr's identity key for AddSeriesOptions is `tvdbId` (lowercased
	// `tvdbid` in Seerr's actual request body) - it has no tmdbId at all on
	// add, unlike Radarr. Resolve it the same way series.ts's `tvdb:` lookup
	// does, so a client that only ever sends tvdbId (which is every real
	// Sonarr client, Seerr included) doesn't hit a spurious "tmdbId is
	// required" 400.
	if (!tmdbId) {
		const tvdbId = (rawBody.tvdbid ?? rawBody.tvdbId) as number | undefined;
		if (tvdbId) {
			const found = await tmdb.findByExternalId(String(tvdbId), 'tvdb_id');
			tmdbId = found.tv_results?.[0]?.id;
		}
	}

	if (!tmdbId) {
		return { ok: false, status: 400, body: { message: 'tmdbId is required' } };
	}

	const rootFolderId = await resolveRootFolderId(rawBody.rootFolderPath);
	if (!rootFolderId) {
		return {
			ok: false,
			status: 400,
			body: { message: `No root folder configured for path: ${rawBody.rootFolderPath}` }
		};
	}

	const scoringProfileId = await resolveScoringProfileId(rawBody.qualityProfileId);
	const addOptions = (rawBody.addOptions ?? {}) as {
		monitor?: string;
		searchForMissingEpisodes?: boolean;
	};
	const monitorType = VALID_MONITOR_TYPES.has(addOptions.monitor ?? '')
		? addOptions.monitor
		: undefined;
	const seriesType = VALID_SERIES_TYPES.has(rawBody.seriesType as string)
		? (rawBody.seriesType as string)
		: undefined;

	const payload: Record<string, unknown> = {
		tmdbId,
		rootFolderId,
		monitored: typeof rawBody.monitored === 'boolean' ? rawBody.monitored : true,
		seasonFolder: typeof rawBody.seasonFolder === 'boolean' ? rawBody.seasonFolder : true,
		searchOnAdd: addOptions.searchForMissingEpisodes ?? false
	};
	if (scoringProfileId) payload.scoringProfileId = scoringProfileId;
	if (monitorType) payload.monitorType = monitorType;
	if (seriesType) payload.seriesType = seriesType;
	if (rawBody.monitorNewItems === 'none') payload.monitorNewItems = 'none';

	// A request for some seasons of a series arrives as the full season list
	// with only the wanted seasons flagged (Seerr builds it from the lookup
	// result). The search on add works on what is monitored, so the flags
	// also decide what gets searched. No usable entry means no selection.
	//
	// Not as in real Sonarr: a season that is missing from the list ends
	// unmonitored here, like one that is listed with `monitored: false`.
	// Sonarr monitors a regular season it was not told about when
	// `monitorNewItems` is `all` (RefreshSeriesService.UpdateSeasons). For
	// a request that names the seasons it wants, "only those" is the
	// reading that does not download more than was asked for.
	const usesSeasonFlags =
		addOptions.monitor == null || SEASON_FLAG_MONITOR_TYPES.has(addOptions.monitor);
	const seasonSelection = usesSeasonFlags ? readSeasonSelection(rawBody.seasons) : [];
	if (seasonSelection.length > 0) {
		const monitoredSeasons = seasonSelection
			.filter((season) => season.monitored)
			.map((season) => season.seasonNumber);
		if (monitoredSeasons.length > 0) {
			payload.monitoredSeasons = monitoredSeasons;
			if (monitoredSeasons.includes(0)) payload.monitorSpecials = true;
		} else {
			// Nothing is wanted, so there is nothing to search for either.
			payload.monitorType = 'none';
			payload.searchOnAdd = false;
		}
	}

	const response = await fetchFn('/api/library/series', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to add series' }
		};
	}

	const seriesId = responseBody.series?.id as string | undefined;
	if (!seriesId) return { ok: true, status: 201, body: responseBody };

	const arrId = await getOrAssignArrId('series', seriesId);
	return { ok: true, status: 201, body: await buildSeriesByArrId(arrId) };
}

/** PUT /movie/{id} - update monitored state/quality profile/availability. */
export async function updateMovieFromArr(
	fetchFn: FetchFn,
	arrId: number,
	rawBody: Record<string, unknown>
): Promise<WriteResult> {
	const movieId = await getEntityIdForArrId('movie', arrId);
	if (!movieId) return { ok: false, status: 404, body: { message: 'Movie not found' } };

	const payload: Record<string, unknown> = {};
	if (typeof rawBody.monitored === 'boolean') payload.monitored = rawBody.monitored;
	const scoringProfileId = await resolveScoringProfileId(rawBody.qualityProfileId);
	if (scoringProfileId) payload.scoringProfileId = scoringProfileId;
	if (VALID_MIN_AVAILABILITY.has(rawBody.minimumAvailability as string)) {
		payload.minimumAvailability = rawBody.minimumAvailability;
	}

	const response = await fetchFn(`/api/library/movies/${movieId}`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to update movie' }
		};
	}

	return { ok: true, status: 200, body: await buildMovieByArrId(arrId) };
}

/**
 * Apply the `seasons[].monitored` flags of a PUT /series body through the
 * season route the Cinephage UI's own season toggle uses.
 *
 * Same rule as real Sonarr's SeriesService.UpdateSeries: only a season
 * whose flag actually changes is touched, and its episodes move with it. A
 * season that keeps its flag keeps the monitoring of its single episodes. The
 * flag is the one clients are told (isSeasonMonitored), so a season that is only
 * on for single episodes becomes monitored as a whole.
 * Returns the failure to answer with, or null when every flag is applied.
 */
async function applySeasonSelection(
	fetchFn: FetchFn,
	seriesId: string,
	selection: SeasonSelection[]
): Promise<WriteResult | null> {
	if (selection.length === 0) return null;

	const seasonRows = await db
		.select({
			id: seasons.id,
			seasonNumber: seasons.seasonNumber,
			monitored: seasons.monitored,
			monitoredByEpisode: seasons.monitoredByEpisode
		})
		.from(seasons)
		.where(eq(seasons.seriesId, seriesId));
	const episodeRows = await db
		.select({ seasonNumber: episodes.seasonNumber, monitored: episodes.monitored })
		.from(episodes)
		.where(eq(episodes.seriesId, seriesId));

	for (const requested of selection) {
		const stored = seasonRows.find((row) => row.seasonNumber === requested.seasonNumber);
		if (!stored) continue;
		const ofSeason = episodeRows.filter((row) => row.seasonNumber === stored.seasonNumber);
		if (isSeasonMonitored(stored, ofSeason) === requested.monitored) continue;

		const failure = await updateSeason(fetchFn, stored.id, {
			monitored: requested.monitored,
			updateEpisodes: true
		});
		if (failure) return failure;
	}
	return null;
}

/** Returns the failure to answer with, or null when the season is updated. */
async function updateSeason(
	fetchFn: FetchFn,
	seasonId: string,
	payload: { monitored: boolean; updateEpisodes?: boolean }
): Promise<WriteResult | null> {
	const response = await fetchFn(`/api/library/seasons/${seasonId}`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
	if (response.ok) return null;
	const responseBody = await response.json().catch(() => ({}));
	return {
		ok: false,
		status: response.status,
		body: { message: responseBody.error ?? 'Failed to update season' }
	};
}

/**
 * PUT /series/{id} - update monitored state/quality profile/type and the
 * per-season monitoring.
 *
 * Seerr's addSeries() requests further seasons of a series that already
 * exists this way: it PUTs the series with the requested seasons flagged in
 * `seasons`, then calls PUT /episode/monitor for the episodes of those
 * seasons that are still unmonitored (see monitorEpisodesFromArr below).
 * The episode call alone is not enough: an episode only counts as monitored
 * while its season is monitored too, so without the season flag the
 * scheduled searches skip exactly the episodes that were just requested.
 */
export async function updateSeriesFromArr(
	fetchFn: FetchFn,
	arrId: number,
	rawBody: Record<string, unknown>
): Promise<WriteResult> {
	const seriesId = await getEntityIdForArrId('series', arrId);
	if (!seriesId) return { ok: false, status: 404, body: { message: 'Series not found' } };

	// Seasons first: turning the series itself monitored can start a search
	// for its missing episodes, and that search has to see the new flags.
	// The internal routes offer no transaction: when the series update
	// fails afterwards, the season flags stay applied and the client gets
	// the error. Sending the same request again converges.
	const seasonSelection = readSeasonSelection(rawBody.seasons);
	const seasonFailure = await applySeasonSelection(fetchFn, seriesId, seasonSelection);
	if (seasonFailure) return seasonFailure;

	const payload: Record<string, unknown> = {};
	if (typeof rawBody.monitored === 'boolean') payload.monitored = rawBody.monitored;
	const scoringProfileId = await resolveScoringProfileId(rawBody.qualityProfileId);
	if (scoringProfileId) payload.scoringProfileId = scoringProfileId;
	if (VALID_SERIES_TYPES.has(rawBody.seriesType as string)) {
		payload.seriesType = rawBody.seriesType;
	}
	if (typeof rawBody.seasonFolder === 'boolean') payload.seasonFolder = rawBody.seasonFolder;

	// The series route rejects an update without a field of its own, which
	// would turn a seasons-only update into an error after it was applied.
	if (Object.keys(payload).length === 0 && seasonSelection.length > 0) {
		return { ok: true, status: 200, body: await buildSeriesByArrId(arrId) };
	}

	const response = await fetchFn(`/api/library/series/${seriesId}`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to update series' }
		};
	}

	return { ok: true, status: 200, body: await buildSeriesByArrId(arrId) };
}

/**
 * DELETE /movie/{id} - real Radarr's DELETE always removes the movie from
 * the library entirely; `deleteFiles` only controls whether files on disk
 * are also removed. Always pass removeFromLibrary=true to match that.
 */
export async function deleteMovieFromArr(
	fetchFn: FetchFn,
	arrId: number,
	options: { deleteFiles?: boolean }
): Promise<WriteResult> {
	const movieId = await getEntityIdForArrId('movie', arrId);
	if (!movieId) return { ok: false, status: 404, body: { message: 'Movie not found' } };

	const params = new URLSearchParams({ removeFromLibrary: 'true' });
	if (options.deleteFiles) params.set('deleteFiles', 'true');

	const response = await fetchFn(`/api/library/movies/${movieId}?${params}`, { method: 'DELETE' });
	if (!response.ok) {
		const responseBody = await response.json().catch(() => ({}));
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to delete movie' }
		};
	}

	return { ok: true, status: 200, body: {} };
}

/** DELETE /series/{id} - same real semantics as deleteMovieFromArr above. */
export async function deleteSeriesFromArr(
	fetchFn: FetchFn,
	arrId: number,
	options: { deleteFiles?: boolean }
): Promise<WriteResult> {
	const seriesId = await getEntityIdForArrId('series', arrId);
	if (!seriesId) return { ok: false, status: 404, body: { message: 'Series not found' } };

	const params = new URLSearchParams({ removeFromLibrary: 'true' });
	if (options.deleteFiles) params.set('deleteFiles', 'true');

	const response = await fetchFn(`/api/library/series/${seriesId}?${params}`, { method: 'DELETE' });
	if (!response.ok) {
		const responseBody = await response.json().catch(() => ({}));
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to delete series' }
		};
	}

	return { ok: true, status: 200, body: {} };
}

/**
 * Monitor episodes, and the seasons of them that are off. Another episode of
 * such a season can still carry the flag from before; it was not searched while
 * the season was off, and nobody asked for it, so it loses the flag first.
 *
 * Not through the internal routes: it has to be one transaction. Of two
 * requests for the same season at the same moment, each would otherwise take
 * the episode of the other for such a leftover.
 */
function monitorWithSeasons(episodeIds: string[]): void {
	const switchedOn = db.transaction((tx) => {
		const off = tx
			.selectDistinct({ id: seasons.id, seriesId: seasons.seriesId })
			.from(seasons)
			.innerJoin(episodes, eq(episodes.seasonId, seasons.id))
			.where(and(inArray(episodes.id, episodeIds), eq(seasons.monitored, false)))
			.all();
		const offIds = off.map((season) => season.id);
		tx.update(episodes).set({ monitored: false }).where(inArray(episodes.seasonId, offIds)).run();
		tx.update(seasons)
			.set({ monitored: true, monitoredByEpisode: true })
			.where(inArray(seasons.id, offIds))
			.run();
		tx.update(episodes).set({ monitored: true }).where(inArray(episodes.id, episodeIds)).run();
		return off;
	});
	for (const seriesId of new Set(switchedOn.map((season) => season.seriesId))) {
		libraryMediaEvents.emitSeriesUpdated(seriesId);
	}
}

/** Returns the failure to answer with, or null when the episodes are updated. */
async function setEpisodesUnmonitored(
	fetchFn: FetchFn,
	episodeIds: string[]
): Promise<WriteResult | null> {
	const response = await fetchFn('/api/library/episodes/batch', {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ episodeIds, monitored: false })
	});
	if (response.ok) return null;
	const responseBody = await response.json().catch(() => ({}));
	return {
		ok: false,
		status: response.status,
		body: { message: responseBody.error ?? 'Failed to unmonitor episodes' }
	};
}

/**
 * PUT /episode/monitor - real Sonarr's bulk episode-monitoring endpoint.
 * Seerr calls this right after updating an already-existing series, to
 * re-monitor specific episodes in the newly-requested seasons: the PUT
 * /series call above carries the season-level `monitored` flags, this one
 * covers single episodes that were unmonitored inside a season that
 * already was monitored.
 *
 * Some clients also request part of a season with this call alone. Sonarr then goes
 * by the flag of the episode, but here an episode only counts as monitored
 * while its season is (EpisodeMonitoredSpecification), so an unmonitored
 * season is turned on with it, and marked: clients are still told it is off, so
 * that a later request for the whole season has something to turn on.
 */
export async function monitorEpisodesFromArr(
	fetchFn: FetchFn,
	episodeArrIds: number[],
	monitored: boolean
): Promise<WriteResult> {
	const episodeIds = (
		await Promise.all(episodeArrIds.map((id) => getEntityIdForArrId('episode', id)))
	).filter((id): id is string => !!id);
	if (episodeIds.length === 0) {
		return { ok: false, status: 404, body: { message: 'No matching episodes found' } };
	}

	if (monitored) {
		monitorWithSeasons(episodeIds);
	} else {
		const failure = await setEpisodesUnmonitored(fetchFn, episodeIds);
		if (failure) return failure;
	}

	return { ok: true, status: 200, body: {} };
}

/**
 * PUT /movie/editor - bulk-apply the same fields to every movie id, via the
 * real `/api/library/movies/batch` PATCH (one call for the whole set,
 * rather than looping per id). Only forwards monitored/qualityProfileId -
 * the batch route doesn't support minimumAvailability, so unlike the
 * single-item PUT above that field is silently dropped here too.
 */
export async function bulkUpdateMoviesFromArr(
	fetchFn: FetchFn,
	arrIds: number[],
	rawBody: Record<string, unknown>
): Promise<WriteResult> {
	const movieIds = (
		await Promise.all(arrIds.map((arrId) => getEntityIdForArrId('movie', arrId)))
	).filter((id): id is string => !!id);
	if (movieIds.length === 0) {
		return { ok: false, status: 404, body: { message: 'No matching movies found' } };
	}

	const updates: Record<string, unknown> = {};
	if (typeof rawBody.monitored === 'boolean') updates.monitored = rawBody.monitored;
	const scoringProfileId = await resolveScoringProfileId(rawBody.qualityProfileId);
	if (scoringProfileId) updates.scoringProfileId = scoringProfileId;

	if (Object.keys(updates).length === 0) {
		return { ok: false, status: 400, body: { message: 'No valid fields to update' } };
	}

	const response = await fetchFn('/api/library/movies/batch', {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ movieIds, updates })
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to update movies' }
		};
	}

	const updatedMovies = await Promise.all(arrIds.map((arrId) => buildMovieByArrId(arrId)));
	return { ok: true, status: 200, body: updatedMovies.filter(Boolean) };
}

/**
 * DELETE /movie/editor - bulk delete, via `/api/library/movies/batch`
 * DELETE with removeFromLibrary=true (same real semantics as the
 * single-item DELETE above - `deleteFiles` only controls whether files on
 * disk are also removed).
 */
export async function bulkDeleteMoviesFromArr(
	fetchFn: FetchFn,
	arrIds: number[],
	options: { deleteFiles?: boolean }
): Promise<WriteResult> {
	const movieIds = (
		await Promise.all(arrIds.map((arrId) => getEntityIdForArrId('movie', arrId)))
	).filter((id): id is string => !!id);
	if (movieIds.length === 0) {
		return { ok: false, status: 404, body: { message: 'No matching movies found' } };
	}

	const response = await fetchFn('/api/library/movies/batch', {
		method: 'DELETE',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			movieIds,
			removeFromLibrary: true,
			deleteFiles: !!options.deleteFiles
		})
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to delete movies' }
		};
	}

	return { ok: true, status: 200, body: {} };
}

/**
 * PUT /series/editor - same shape as bulkUpdateMoviesFromArr above, via
 * `/api/library/series/batch` PATCH. seriesType/seasonFolder aren't
 * supported by that batch route (only monitored/scoringProfileId are), so
 * unlike the single-item PUT above those fields are silently dropped here.
 */
export async function bulkUpdateSeriesFromArr(
	fetchFn: FetchFn,
	arrIds: number[],
	rawBody: Record<string, unknown>
): Promise<WriteResult> {
	const seriesIds = (
		await Promise.all(arrIds.map((arrId) => getEntityIdForArrId('series', arrId)))
	).filter((id): id is string => !!id);
	if (seriesIds.length === 0) {
		return { ok: false, status: 404, body: { message: 'No matching series found' } };
	}

	const updates: Record<string, unknown> = {};
	if (typeof rawBody.monitored === 'boolean') updates.monitored = rawBody.monitored;
	const scoringProfileId = await resolveScoringProfileId(rawBody.qualityProfileId);
	if (scoringProfileId) updates.scoringProfileId = scoringProfileId;

	if (Object.keys(updates).length === 0) {
		return { ok: false, status: 400, body: { message: 'No valid fields to update' } };
	}

	const response = await fetchFn('/api/library/series/batch', {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ seriesIds, updates })
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to update series' }
		};
	}

	const updatedSeries = await Promise.all(arrIds.map((arrId) => buildSeriesByArrId(arrId)));
	return { ok: true, status: 200, body: updatedSeries.filter(Boolean) };
}

/**
 * DELETE /series/editor - same shape as bulkDeleteMoviesFromArr above, via
 * `/api/library/series/batch` DELETE with removeFromLibrary=true.
 */
export async function bulkDeleteSeriesFromArr(
	fetchFn: FetchFn,
	arrIds: number[],
	options: { deleteFiles?: boolean }
): Promise<WriteResult> {
	const seriesIds = (
		await Promise.all(arrIds.map((arrId) => getEntityIdForArrId('series', arrId)))
	).filter((id): id is string => !!id);
	if (seriesIds.length === 0) {
		return { ok: false, status: 404, body: { message: 'No matching series found' } };
	}

	const response = await fetchFn('/api/library/series/batch', {
		method: 'DELETE',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			seriesIds,
			removeFromLibrary: true,
			deleteFiles: !!options.deleteFiles
		})
	});
	const responseBody = await response.json().catch(() => ({}));
	if (!response.ok) {
		return {
			ok: false,
			status: response.status,
			body: { message: responseBody.error ?? 'Failed to delete series' }
		};
	}

	return { ok: true, status: 200, body: {} };
}
