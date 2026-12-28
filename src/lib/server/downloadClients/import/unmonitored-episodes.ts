/**
 * An automatic search takes a season pack for the episodes that are monitored,
 * but the pack brings the others along. The library file of an episode that the
 * user has switched off is not replaced by such a download.
 *
 * Monitored is what the scheduled searches understand by it: the series, the
 * season and the episode, see EpisodeMonitoredSpecification.
 */

import { inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes } from '#lib/server/db/schema.js';
import { isEpisodeMonitored } from '#lib/server/monitoring/specifications/MonitoredSpecification.js';
import type { GrabReason } from '#lib/types/grab-reason.js';

/**
 * Whether a download leaves the files of unmonitored episodes alone. A search
 * that a person started is stored as automatic as well, but may be for an
 * episode that is not monitored; only the reason of the grab tells it apart.
 */
export function keepsUnmonitoredFiles(grab: {
	isAutomatic?: boolean | null;
	grabReason?: GrabReason | null;
}): boolean {
	return grab.isAutomatic === true && grab.grabReason !== 'manual';
}

/**
 * How the message of a pack ends of which nothing was imported because none of
 * its episodes is monitored. A retry knows such a row by it.
 */
export const RETRY_WHEN_MONITORED = '"Retry import" imports what is monitored by then';

/** Which of these episodes are not monitored now. */
export async function findUnmonitoredEpisodes(episodeIds: string[]): Promise<Set<string>> {
	const unmonitored = new Set<string>();
	if (episodeIds.length === 0) return unmonitored;
	const rows = await db.query.episodes.findMany({
		where: inArray(episodes.id, episodeIds),
		with: { series: true }
	});
	// The rule reads the season from the database when the other two flags are on.
	// Its answer is then the same for every episode of the season: ask once.
	const bySeason = new Map<string, boolean>();
	for (const { series, ...episode } of rows) {
		const season =
			series.monitored && episode.monitored ? `${series.id}/${episode.seasonId}` : undefined;
		let isMonitored = season === undefined ? undefined : bySeason.get(season);
		if (isMonitored === undefined) {
			isMonitored = await isEpisodeMonitored({ series, episode });
			if (season !== undefined) bySeason.set(season, isMonitored);
		}
		if (!isMonitored) unmonitored.add(episode.id);
	}
	return unmonitored;
}
