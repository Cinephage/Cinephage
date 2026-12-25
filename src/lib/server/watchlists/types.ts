export interface WatchlistEntry {
	/** The title's id on the service, stable across syncs. */
	key: string;
	mediaType: 'movie' | 'series';
	title: string;
	year?: number;
	/** Missing when the service does not say it with the list: see `resolveTmdbId`. */
	tmdbId?: number;
}

/** The service refused the user's link: it has to be made again. */
export class WatchlistAuthError extends Error {
	constructor(message = 'The service no longer accepts this link') {
		super(message);
		this.name = 'WatchlistAuthError';
	}
}
