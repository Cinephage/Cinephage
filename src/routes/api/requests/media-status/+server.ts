/**
 * GET /api/requests/media-status?mediaType=&tmdbId=
 *
 * Pre-submit state for the request modal: the scopes held by active
 * requests for this title (any requester - duplicates are cross-user, so
 * the modal must lock those rows), which episodes already have files and
 * what monitoring already covers.
 * Aggregate scope data only; no usernames or request ids cross the wire.
 */

import type { RequestHandler } from './$types.js';
import { db } from '#lib/server/db/index.js';
import { movies, requests } from '#lib/server/db/schema.js';
import { and, eq, inArray } from 'drizzle-orm';
import { ACTIVE_REQUEST_STATUSES } from '#lib/server/requests/types.js';
import { getSeriesLibraryState } from '#lib/server/requests/requestable.js';
import { hiddenLibrariesFor, isTmdbTitleHidden } from '#lib/server/library/visibility.js';

/** What is already requested, monitored or available for one title. */
export const GET: RequestHandler = async (event) => {
	if (!event.locals.user) {
		return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}

	const mediaType = event.url.searchParams.get('mediaType');
	const tmdbIdParam = Number(event.url.searchParams.get('tmdbId'));
	if (
		(mediaType !== 'movie' && mediaType !== 'series') ||
		!Number.isInteger(tmdbIdParam) ||
		tmdbIdParam <= 0
	) {
		return Response.json({ success: false, error: 'Invalid mediaType or tmdbId' }, { status: 400 });
	}

	// A hidden title reads as one that is neither there nor asked for.
	const hidden = isTmdbTitleHidden(mediaType, tmdbIdParam, hiddenLibrariesFor(event.locals.user));
	if (hidden) {
		const nothing = { success: true, mediaType, tmdbId: tmdbIdParam, inLibrary: false };
		return Response.json(
			mediaType === 'movie'
				? { ...nothing, active: false, hasFile: false, monitored: false, availableEpisodes: [] }
				: {
						...nothing,
						activeScopes: [],
						availableEpisodes: [],
						monitoredEpisodes: [],
						completeSeasons: [],
						monitoredSeasons: []
					}
		);
	}

	const activeRows = await db
		.select({ seasons: requests.seasons, episodes: requests.episodes })
		.from(requests)
		.where(
			and(
				eq(requests.mediaType, mediaType),
				eq(requests.tmdbId, tmdbIdParam),
				inArray(requests.status, [...ACTIVE_REQUEST_STATUSES])
			)
		);

	if (mediaType === 'movie') {
		const [movie] = await db
			.select({ hasFile: movies.hasFile, monitored: movies.monitored })
			.from(movies)
			.where(eq(movies.tmdbId, tmdbIdParam))
			.limit(1);
		return Response.json({
			success: true,
			mediaType,
			tmdbId: tmdbIdParam,
			active: activeRows.length > 0,
			inLibrary: !!movie,
			hasFile: movie?.hasFile ?? false,
			monitored: movie?.monitored ?? false,
			availableEpisodes: [] as string[]
		});
	}

	const state = await getSeriesLibraryState(tmdbIdParam);

	return Response.json({
		success: true,
		mediaType,
		tmdbId: tmdbIdParam,
		activeScopes: activeRows.map((r) => ({
			seasons: r.seasons ?? [],
			episodes: r.episodes ?? []
		})),
		inLibrary: state.inLibrary,
		availableEpisodes: [...state.availableEpisodes],
		monitoredEpisodes: [...state.monitoredEpisodes],
		completeSeasons: [...state.completeSeasons],
		monitoredSeasons: [...state.monitoredSeasons]
	});
};
