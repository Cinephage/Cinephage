/**
 * Leaves an imported show with the monitored episodes it had in Sonarr.
 *
 * "Monitor everything" means more here than there when TMDB, or the episode order
 * the show is stored in, has episodes that Sonarr does not know. Nobody was looking
 * for those that have aired, and the next search would download them. One that has
 * not aired is new to Sonarr: whether to look for it is up to `monitorNewItems` and
 * the season, also when Sonarr monitors only some of its episodes.
 *
 * Episodes are compared by season and episode number. Where the two number a show
 * differently in part, one that Sonarr monitors can be switched off, and an upcoming
 * one can count as new although Sonarr has it.
 */

import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, seasons } from '#lib/server/db/schema.js';
import { isAiredEpisode } from '#lib/server/library/aired-episodes.js';
import type { ArrEpisode, ArrSeries } from './ArrClient.js';

const keyOf = (episode: { seasonNumber: number; episodeNumber: number }) =>
	`${episode.seasonNumber}x${episode.episodeNumber}`;

export interface SourceEpisodesResult {
	/** Episodes that were switched off and whose number Sonarr does not have. */
	unknown: number;
	/** The show has aired, and no number that Sonarr monitors exists here. */
	isUnmatched: boolean;
}

/** To be called for a show that was just added. */
export function keepToSource(
	seriesId: string,
	source: ArrEpisode[],
	{ monitorNewItems, seasons: sourceSeasons = [] }: Pick<ArrSeries, 'monitorNewItems' | 'seasons'>
): SourceEpisodesResult {
	const known = new Set(source.map(keyOf));
	const wanted = new Set(source.filter(({ monitored }) => monitored).map(keyOf));
	const seasonFlags = new Map(
		sourceSeasons.map(({ seasonNumber, monitored }) => [seasonNumber, monitored])
	);
	const knownSeasons = new Set(
		[...source, ...sourceSeasons].map(({ seasonNumber }) => seasonNumber)
	);

	return db.transaction((tx) => {
		const stored = tx
			.select({
				id: episodes.id,
				seasonNumber: episodes.seasonNumber,
				episodeNumber: episodes.episodeNumber,
				airDate: episodes.airDate,
				monitored: episodes.monitored
			})
			.from(episodes)
			.where(eq(episodes.seriesId, seriesId))
			.all();
		const isUnmatched =
			wanted.size > 0 &&
			stored.some((episode) => isAiredEpisode(episode.airDate)) &&
			!stored.some((episode) => wanted.has(keyOf(episode)));
		// Specials do not count: both often have some, however the seasons are numbered.
		const isRenumbered =
			isUnmatched &&
			!stored.some((episode) => episode.seasonNumber > 0 && known.has(keyOf(episode)));

		const takesNew = monitorNewItems !== 'none' && wanted.size > 0 && !isRenumbered;
		// As in Sonarr: a season it has decides for its new episodes, and a new one is taken.
		const isFollowed = (seasonNumber: number) =>
			takesNew &&
			seasonNumber > 0 &&
			(seasonFlags.get(seasonNumber) ?? !knownSeasons.has(seasonNumber));
		const isMonitored = (episode: (typeof stored)[number]) => {
			if (known.has(keyOf(episode))) return wanted.has(keyOf(episode));
			if (isAiredEpisode(episode.airDate)) return false;
			if (episode.seasonNumber === 0) return takesNew && Boolean(episode.monitored);
			return isFollowed(episode.seasonNumber);
		};

		for (const monitored of [true, false]) {
			const ids = stored
				.filter((episode) => episode.monitored !== monitored && isMonitored(episode) === monitored)
				.map(({ id }) => id);
			tx.update(episodes).set({ monitored }).where(inArray(episodes.id, ids)).run();
		}
		const seasonRows = tx.select().from(seasons).where(eq(seasons.seriesId, seriesId)).all();
		for (const season of seasonRows) {
			const own = stored.filter(({ seasonNumber }) => seasonNumber === season.seasonNumber);
			// What appears later in a season without episodes is new.
			const monitored =
				own.length > 0
					? own.some(isMonitored)
					: seasonFlags.get(season.seasonNumber) !== false &&
						(season.monitored || isFollowed(season.seasonNumber));
			if (monitored !== season.monitored) {
				tx.update(seasons).set({ monitored }).where(eq(seasons.id, season.id)).run();
			}
		}
		return {
			unknown: stored.filter(
				(episode) => episode.monitored && !isMonitored(episode) && !known.has(keyOf(episode))
			).length,
			isUnmatched
		};
	});
}
