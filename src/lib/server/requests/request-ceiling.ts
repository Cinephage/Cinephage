/**
 * The resolution ceiling of people who asked for more of a title that was in
 * the library already. Approval puts the ceiling on a title it adds; one that
 * was there keeps its own settings, so the ceiling is read from the open
 * request and holds only for what that request covers.
 */

import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, requests, type movies, type series } from '#lib/server/db/schema.js';
import { isAboveResolution, type DesiredQuality } from '#lib/types/library.js';
import {
	episodesInScope,
	loadLibraryEpisodes,
	scopeSeasonNumbers,
	type LibraryEpisode,
	type LibrarySeries
} from './series-scope.js';

/**
 * How long a grab waits for TMDB, which only a series in another episode order
 * needs. TMDB calls have no timeout, and the grab holds the title's lock.
 */
export const SCOPE_TIMEOUT_MS = 3000;

/** How long TMDB is not asked again after that: a search tries many releases. */
export const SCOPE_RETRY_MS = 60 * 1000;

/** Series id -> when TMDB may be asked again. */
const silentUntil = new Map<string, number>();

function lowest(ceilings: (DesiredQuality | null)[]): DesiredQuality | null {
	return ceilings.reduce(
		(low, ceiling) => (!low || isAboveResolution(low, ceiling) ? ceiling : low),
		null
	);
}

/**
 * Whether the title was in the library before the request was approved. One the
 * request added carries the ceiling itself, and an admin may have changed it there.
 */
function wasThereBefore(added: string | null, decidedAt: string | null): boolean {
	return (added ?? '') < (decidedAt ?? '');
}

/** The lowest ceiling of the open requests for a movie. */
export async function movieRequestCeiling(
	movie: Pick<typeof movies.$inferSelect, 'id' | 'added'>
): Promise<DesiredQuality | null> {
	const rows = await db
		.select({ maxResolution: requests.maxResolution, decidedAt: requests.decidedAt })
		.from(requests)
		.where(
			and(
				eq(requests.movieId, movie.id),
				eq(requests.status, 'approved'),
				isNotNull(requests.maxResolution)
			)
		);
	return lowest(
		rows.filter((row) => wasThereBefore(movie.added, row.decidedAt)).map((row) => row.maxResolution)
	);
}

/** The lowest ceiling of the open requests that cover any of the episodes. */
export async function episodeRequestCeiling(
	show: LibrarySeries & Pick<typeof series.$inferSelect, 'added'>,
	episodeIds: string[]
): Promise<DesiredQuality | null> {
	const capped = await db
		.select({
			maxResolution: requests.maxResolution,
			decidedAt: requests.decidedAt,
			seasons: requests.seasons,
			episodes: requests.episodes
		})
		.from(requests)
		.where(
			and(
				eq(requests.seriesId, show.id),
				eq(requests.status, 'approved'),
				isNotNull(requests.maxResolution)
			)
		);
	const rows = capped.filter((row) => wasThereBefore(show.added, row.decidedAt));
	if (rows.length === 0) return null;

	const open = rows.map((row) => ({
		...row,
		scope: { seasons: row.seasons ?? [], episodes: row.episodes ?? [] }
	}));
	const unreadSeasons = new Set<number>();
	const library = await loadInTime(
		show,
		open.flatMap(({ scope }) => scopeSeasonNumbers(scope)),
		unreadSeasons
	);
	// Without TMDB nobody can tell what a request covers, so its ceiling holds
	// for the whole series. A refused release comes back, a download does not.
	if (!library) return lowest(open.map((row) => row.maxResolution));

	const fileAddedAt = await loadFileDates(show.id);
	const targets = new Set(episodeIds);

	return lowest(
		open
			.filter(({ scope, decidedAt }) => {
				if (scopeSeasonNumbers(scope).some((season) => unreadSeasons.has(season))) return true;
				return episodesInScope(library, scope).some(
					(episode) =>
						targets.has(episode.id) &&
						// A file from before the request is not what it asked for.
						!(episode.hasFile && (fileAddedAt.get(episode.id) ?? '') < (decidedAt ?? ''))
				);
			})
			.map((row) => row.maxResolution)
	);
}

/** The series' episodes, or null when TMDB does not answer in time or did not a moment ago. */
async function loadInTime(
	show: LibrarySeries,
	seasonNumbers: number[],
	unreadSeasons: Set<number>
): Promise<LibraryEpisode[] | null> {
	if (Date.now() < (silentUntil.get(show.id) ?? 0)) return null;
	silentUntil.delete(show.id);

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			silentUntil.set(show.id, Date.now() + SCOPE_RETRY_MS);
			resolve(null);
		}, SCOPE_TIMEOUT_MS);
	});
	try {
		return await Promise.race([loadLibraryEpisodes(show, seasonNumbers, unreadSeasons), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Episode id -> when its newest file was added. */
async function loadFileDates(seriesId: string): Promise<Map<string, string>> {
	const files = await db
		.select({ episodeIds: episodeFiles.episodeIds, dateAdded: episodeFiles.dateAdded })
		.from(episodeFiles)
		.where(eq(episodeFiles.seriesId, seriesId));
	const dates = new Map<string, string>();
	for (const { episodeIds, dateAdded } of files) {
		for (const id of episodeIds ?? []) {
			if (dateAdded && dateAdded > (dates.get(id) ?? '')) dates.set(id, dateAdded);
		}
	}
	return dates;
}
