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
}
