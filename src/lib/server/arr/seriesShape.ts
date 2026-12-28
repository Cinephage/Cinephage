/**
 * Series-specific helper for building Sonarr-compatible resources.
 * Image/slug/title helpers are shared with movies via movieShape.ts.
 */

/** SeriesStatusType enum: continuing | ended | upcoming | deleted. */
export function deriveSeriesStatus(status: string | null): string {
	switch (status) {
		case 'Continuing':
			return 'continuing';
		case 'Ended':
			return 'ended';
		case 'Upcoming':
			return 'upcoming';
		default:
			return 'continuing';
	}
}

/**
 * `airDateUtc` of an episode: a full timestamp, where Cinephage only knows the
 * day. Typed clients fail on the whole list when one entry holds
 * a bare date.
 */
export function toAirDateUtc(airDate: string | null): string | null {
	const time = airDate ? new Date(airDate).getTime() : NaN;
	return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * The `monitored` flag of a season as Sonarr would have it. Here a season also
 * has to be on for single episodes a client asked for (see
 * monitorEpisodesFromArr), where Sonarr leaves it off. Reported as on, it would
 * tell a client that nothing is left to ask for, and turning it on would change
 * nothing.
 */
export function isSeasonMonitored(
	season: { monitored: boolean | null; monitoredByEpisode: boolean },
	seasonEpisodes: { monitored: boolean | null }[]
): boolean {
	if (!season.monitored) return false;
	return !season.monitoredByEpisode || seasonEpisodes.every((episode) => episode.monitored);
}
