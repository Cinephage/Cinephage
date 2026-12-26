/**
 * What can still be requested of a title that is already in the library.
 * One definition for the request endpoint, the media-status data behind the
 * request modal and the detail pages that offer the request action.
 */

import { and, eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { movies, requests, seasons } from '#lib/server/db/schema.js';
import { blockedMediaService } from '#lib/server/blocked-media/service.js';
import { getRequestSettingsService } from './RequestSettingsService.js';
import { getUserRequestSettingsService } from './UserRequestSettingsService.js';
import { ACTIVE_REQUEST_STATUSES } from './types.js';
import { findLibrarySeries, loadLibraryEpisodes, usesDefaultOrdering } from './series-scope.js';
import { createChildLogger } from '#lib/logging/index.js';
import { hiddenLibrariesFor, isTmdbTitleHidden } from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'Requestable', logDomain: 'system' });

export interface SeriesLibraryState {
	inLibrary: boolean;
	/** False for a series stored in another episode order than TMDB's. */
	defaultOrdering: boolean;
	/** Seasons the library has at least one episode of. */
	listedSeasons: Set<number>;
	/** "SxE" keys of episodes that have a file. */
	availableEpisodes: Set<string>;
	/** "SxE" keys of episodes without a file that monitoring already wants. */
	monitoredEpisodes: Set<string>;
	/** Seasons in which every episode has a file. */
	completeSeasons: Set<number>;
	/** Seasons in which every episode without a file is already wanted. */
	monitoredSeasons: Set<number>;
}

/**
 * Keys and season numbers are the ones requests use. `seasonNumbers` limits
 * what is read from TMDB for a series stored in another order.
 */
export async function getSeriesLibraryState(
	tmdbId: number,
	seasonNumbers?: number[]
): Promise<SeriesLibraryState> {
	const state: SeriesLibraryState = {
		inLibrary: false,
		defaultOrdering: true,
		listedSeasons: new Set(),
		availableEpisodes: new Set(),
		monitoredEpisodes: new Set(),
		completeSeasons: new Set(),
		monitoredSeasons: new Set()
	};
	const show = await findLibrarySeries({ tmdbId });
	if (!show) return state;
	state.inLibrary = true;
	state.defaultOrdering = usesDefaultOrdering(show);

	const seasonRows = await db
		.select({ id: seasons.id, monitored: seasons.monitored })
		.from(seasons)
		.where(eq(seasons.seriesId, show.id));
	const wantedSeasonIds = new Set(seasonRows.filter((s) => s.monitored).map((s) => s.id));

	/** Season -> whether all of its missing episodes are wanted. */
	const incomplete = new Map<number, boolean>();
	for (const episode of await loadLibraryEpisodes(show, seasonNumbers)) {
		if (episode.seasonNumber === null) continue;
		state.listedSeasons.add(episode.seasonNumber);
		const key = `${episode.seasonNumber}x${episode.episodeNumber}`;
		if (episode.hasFile) {
			state.availableEpisodes.add(key);
			continue;
		}
		// The same three flags the scheduled searches require.
		const wanted = Boolean(
			show.monitored && wantedSeasonIds.has(episode.seasonId ?? '') && episode.monitored
		);
		if (wanted) state.monitoredEpisodes.add(key);
		incomplete.set(episode.seasonNumber, (incomplete.get(episode.seasonNumber) ?? true) && wanted);
	}
	for (const seasonNumber of state.listedSeasons) {
		const allWanted = incomplete.get(seasonNumber);
		if (allWanted === undefined) state.completeSeasons.add(seasonNumber);
		else if (allWanted) state.monitoredSeasons.add(seasonNumber);
	}
	return state;
}

type RequestableTitle =
	| { mediaType: 'movie'; tmdbId: number }
	| {
			mediaType: 'series';
			tmdbId: number;
			/** TMDB's season list. */
			seasons: { season_number: number; episode_count?: number }[];
	  };

/**
 * Whether the detail page should offer a viewer the request action for a title
 * that is in the library. False for admins (they manage the library directly)
 * and for titles outside the library, which keep their own rule.
 */
export async function canRequestFromLibrary(
	viewer: { id: string; role?: string | null } | null | undefined,
	title: RequestableTitle
): Promise<boolean> {
	if (!viewer || viewer.role === 'admin') return false;
	if (isTmdbTitleHidden(title.mediaType, title.tmdbId, hiddenLibrariesFor(viewer))) return false;
	try {
		return await hasSomethingToRequest(viewer.id, title);
	} catch (error) {
		// Only decides whether a button shows: the page must still load.
		logger.warn(
			{ tmdbId: title.tmdbId, error: error instanceof Error ? error.message : String(error) },
			'[Requests] Could not tell whether more of a title can be requested'
		);
		return false;
	}
}

async function hasSomethingToRequest(viewerId: string, title: RequestableTitle): Promise<boolean> {
	const settings = await getRequestSettingsService().getRequestSettings();
	if (!settings.requestsEnabled) return false;
	const overrides = await getUserRequestSettingsService().getUserRequestSettings(viewerId);
	if (overrides.requestsDisabled) return false;
	if (
		await blockedMediaService.isBlocked(title.tmdbId, title.mediaType === 'movie' ? 'movie' : 'tv')
	) {
		return false;
	}

	const activeRequests = await db
		.select({ seasons: requests.seasons, episodes: requests.episodes })
		.from(requests)
		.where(
			and(
				eq(requests.mediaType, title.mediaType),
				eq(requests.tmdbId, title.tmdbId),
				inArray(requests.status, [...ACTIVE_REQUEST_STATUSES])
			)
		);

	if (title.mediaType === 'movie') {
		const [movie] = await db
			.select({ hasFile: movies.hasFile, monitored: movies.monitored })
			.from(movies)
			.where(eq(movies.tmdbId, title.tmdbId))
			.limit(1);
		return Boolean(movie && !movie.hasFile && !movie.monitored) && activeRequests.length === 0;
	}

	const state = await getSeriesLibraryState(title.tmdbId);
	if (!state.inLibrary) return false;
	const requested = new Set(activeRequests.flatMap((r) => r.seasons ?? []));
	/** Episodes that are on disk, wanted or asked for. */
	const taken = new Set([
		...state.availableEpisodes,
		...state.monitoredEpisodes,
		...activeRequests.flatMap((r) =>
			(r.episodes ?? []).map((e) => `${e.seasonNumber}x${e.episodeNumber}`)
		)
	]);
	const takenIn = (season: number) =>
		[...taken].filter((key) => key.startsWith(`${season}x`)).length;
	return title.seasons.some(
		(s) =>
			s.season_number > 0 &&
			(s.episode_count ?? 0) > 0 &&
			// Another episode order: a season without a match would be refused.
			(state.defaultOrdering || state.listedSeasons.has(s.season_number)) &&
			!state.completeSeasons.has(s.season_number) &&
			!state.monitoredSeasons.has(s.season_number) &&
			!requested.has(s.season_number) &&
			takenIn(s.season_number) < (s.episode_count ?? 0)
	);
}
