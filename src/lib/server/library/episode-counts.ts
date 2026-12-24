/**
 * How many episodes a series and its seasons have, and how many of them have a
 * file: the numbers behind "4 / 6", the completion bar and the library filters.
 *
 * An episode counts once it has aired, or as soon as it has a file: a season can
 * be released at once while its last episodes still carry a later air date, and
 * their files must not be missing from the numbers. Specials count for their
 * season, and for the series only when it monitors them.
 */

import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, seasons, series } from '#lib/server/db/schema.js';
import { todayDateString } from '#lib/utils/format.js';
import { isAiredEpisode } from './aired-episodes.js';

export interface EpisodeCounts {
	episodeCount: number;
	episodeFileCount: number;
}

interface CountableEpisode {
	airDate: string | null;
	hasFile: boolean | null;
}

export function countsAsEpisode(episode: CountableEpisode, today = todayDateString()): boolean {
	return Boolean(episode.hasFile) || isAiredEpisode(episode.airDate, today);
}

/** Count again after episodes or their files changed. */
export async function refreshEpisodeCounts(seriesId: string): Promise<EpisodeCounts> {
	const [show] = await db
		.select({ monitorSpecials: series.monitorSpecials })
		.from(series)
		.where(eq(series.id, seriesId));
	const all = await db
		.select({
			seasonNumber: episodes.seasonNumber,
			airDate: episodes.airDate,
			hasFile: episodes.hasFile
		})
		.from(episodes)
		.where(eq(episodes.seriesId, seriesId));

	const today = todayDateString();
	const total: EpisodeCounts = { episodeCount: 0, episodeFileCount: 0 };
	const bySeason = new Map<number, EpisodeCounts>();
	for (const episode of all) {
		const season = bySeason.get(episode.seasonNumber) ?? { episodeCount: 0, episodeFileCount: 0 };
		bySeason.set(episode.seasonNumber, season);
		if (!countsAsEpisode(episode, today)) continue;

		const counters =
			episode.seasonNumber !== 0 || show?.monitorSpecials ? [season, total] : [season];
		for (const counter of counters) {
			counter.episodeCount++;
			if (episode.hasFile) counter.episodeFileCount++;
		}
	}

	db.transaction((tx) => {
		tx.update(series).set(total).where(eq(series.id, seriesId)).run();
		for (const [seasonNumber, counts] of bySeason) {
			tx.update(seasons)
				// A season that is still to come keeps the number of episodes it was
				// announced with.
				.set(counts.episodeCount > 0 ? counts : { episodeFileCount: 0 })
				.where(and(eq(seasons.seriesId, seriesId), eq(seasons.seasonNumber, seasonNumber)))
				.run();
		}
	});
	return total;
}
