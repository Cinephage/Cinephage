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
 * day. Typed clients (Silo, in Go) fail on the whole list when one entry holds
 * a bare date.
 */
export function toAirDateUtc(airDate: string | null): string | null {
	const time = airDate ? new Date(airDate).getTime() : NaN;
	return Number.isNaN(time) ? null : new Date(time).toISOString();
}
