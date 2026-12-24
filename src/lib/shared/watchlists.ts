/** Services a user can link to have their watchlist turned into requests. */
export const WATCHLIST_PROVIDERS = ['trakt', 'plex'] as const;
export type WatchlistProviderId = (typeof WATCHLIST_PROVIDERS)[number];

/**
 * Why the last sync did not do everything:
 * - auth: the service no longer accepts the link, it has to be made again
 * - setup: the admin's Trakt application is missing
 * - quota: the user's request quota is used up, the rest waits
 * - requests_off: this user may not request at the moment
 * - unavailable: the service could not be reached
 */
export type WatchlistIssue = 'auth' | 'setup' | 'quota' | 'requests_off' | 'unavailable';

/**
 * What was done with a title of a watchlist:
 * - requested: it was turned into a request
 * - present: it was in the library or requested already
 * - refused: it is blocked, or was declined recently
 * - existing: it was on the list before the account was linked
 * - unmatched: it has no TMDB id
 */
export type WatchlistOutcome = 'requested' | 'present' | 'refused' | 'existing' | 'unmatched';

export interface WatchlistAccount {
	id: string;
	provider: WatchlistProviderId;
	username: string | null;
	enabled: boolean;
	requestMovies: boolean;
	requestSeries: boolean;
	lastSyncedAt: string | null;
	lastIssue: WatchlistIssue | null;
	/** Titles of the list that became requests. */
	requestedCount: number;
	/** Titles that were on it before it was linked, and that nothing was done with. */
	existingCount: number;
}

export interface WatchlistOverview {
	accounts: WatchlistAccount[];
	/** Services that can be linked: Trakt needs the admin to set it up first. */
	available: WatchlistProviderId[];
}

export interface WatchlistSyncResult {
	requested: number;
	issue: WatchlistIssue | null;
}
