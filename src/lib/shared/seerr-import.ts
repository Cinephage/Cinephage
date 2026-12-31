import type { RequestStatus } from '#lib/server/requests/types.js';

/** Seerr's MediaRequestStatus, by name. */
export type SeerrSourceStatus = 'pending' | 'approved' | 'declined' | 'failed' | 'completed';

export type SeerrSkipReason =
	| 'already_imported'
	| 'already_requested'
	| 'unmatched_user'
	| '4k'
	| 'unsupported_type'
	| 'missing_media'
	| 'no_seasons'
	| 'unknown_status'
	| 'order_unknown'
	| 'invalid_date';

/** not_read: the file could not be read again for the tokens. */
export type AdoptResult = 'adopted' | 'kept_existing' | 'failed' | 'not_read';

/** Watchlist links switched on, and for which media type. */
export interface WatchlistCounts {
	links: number;
	movies: number;
	series: number;
}

export interface SeerrImportReport {
	/** False for a preview, which counts what an import would do. */
	applied: boolean;
	users: {
		matched: number;
		unmatched: { seerrId: number; name: string; requests: number }[];
	};
	requests: {
		total: number;
		imported: number;
		statuses: { from: SeerrSourceStatus; to: RequestStatus; movie: number; series: number }[];
		skipped: Partial<Record<SeerrSkipReason, number>>;
		/** Of those to import, the ones whose title is not in the library. */
		withoutTitle: number;
		/** Of these, how many got their name from TMDB. Zero for a preview. */
		named: number;
		/** Imported by an earlier run and still called by their TMDB number. */
		unnamedBefore: number;
		/** Of these, how many this run named. Zero for a preview. */
		namedBefore: number;
	};
	/** Of the matched people with a token in the Seerr database. */
	plexTokens: {
		/** Accounts that can get a link: not banned, and without one so far. */
		available: number;
		/** Accounts that have a link already, which is left as it is. */
		linked: number;
		/** People whose account is banned: they get none. */
		banned: number;
		/** People whose stored value does not look like a token: they get none. */
		invalid: number;
		/** Of `available`, the ones that had watchlist requests on in Seerr. */
		watchlistOn: WatchlistCounts;
		/** Only when the import was asked to take them over. */
		results?: Partial<Record<AdoptResult, number>>;
		/** Only when the import was asked to keep the watchlist setting. */
		switchedOn?: WatchlistCounts;
	};
}
