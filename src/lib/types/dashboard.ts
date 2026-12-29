export type { UpcomingItem } from '#lib/server/calendar/queries.js';

export interface RecentlyAddedMovie {
	id: string;
	tmdbId: number;
	title: string;
	year: number | null;
	posterPath: string | null;
	backdropPath: string | null;
	runtime: number | null;
	genres: string[] | null;
	hasFile: boolean | null;
	monitored: boolean | null;
	added: string | null;
	availability?: string;
	isReleased?: boolean;
}

export interface RecentlyAddedSeries {
	id: string;
	tmdbId: number;
	title: string;
	year: number | null;
	posterPath: string | null;
	backdropPath: string | null;
	genres: string[] | null;
	episodeFileCount: number;
	episodeCount: number;
	airedMissingCount: number;
	added: string | null;
}

export interface MissingAlbum {
	id: string;
	title: string;
	artistName: string;
	year: number | null;
	trackCount: number | null;
	hasCover: boolean;
}

export interface MissingEpisode {
	id: string;
	seriesId: string;
	seasonNumber: number;
	episodeNumber: number;
	title: string | null;
	airDate: string | null;
	series?: {
		id: string;
		title: string;
		posterPath: string | null;
	} | null;
}

export interface RecentlyAddedAlbum {
	id: string;
	title: string;
	artistName: string;
	year: number | null;
	hasFile: boolean | null;
	monitored: boolean | null;
	trackCount: number | null;
	missingTrackCount: number;
	/** True when a local cover or a MusicBrainz edition can serve the art. */
	hasCover: boolean;
	added: string | null;
}

export interface RecentlyAddedData {
	movies: RecentlyAddedMovie[];
	series: RecentlyAddedSeries[];
	albums: RecentlyAddedAlbum[];
}

export interface DashboardConfig {
	indexerCount: number;
	downloadClientCount: number;
	rootFolderCount: number;
	tmdbConfigured: boolean;
}

export interface DashboardStats {
	movies: {
		total: number;
		withFile: number;
		missing: number;
		inCinemas: number;
		unreleased: number;
		unmonitoredMissing: number;
		monitored: number;
	};
	series: {
		total: number;
		monitored: number;
	};
	episodes: {
		total: number;
		withFile: number;
		missing: number;
		unaired: number;
		unmonitoredMissing: number;
		monitored: number;
	};
	/** Albums are music's acquisition unit, so its library counts are album counts. */
	albums: {
		total: number;
		withFile: number;
		missing: number;
		monitored: number;
	};
	/** The files under those albums, counted the way episodes are for TV. */
	tracks: {
		total: number;
		withFile: number;
		missing: number;
		unmonitoredMissing: number;
	};
	activeDownloads: number;
	queuedDownloads: number;
	stalledDownloads: number;
	pausedDownloads: number;
	downloadSpeedBytes: number;
	downloadAvgProgress: number;
	movingDownloads: number;
	completedDownloadsLast24h: number;
	/** The most recent failures still in the queue; `items` stops at 50. */
	failedDownloads: {
		count: number;
		items: { id: string; title: string }[];
	};
	unmatchedFiles: number;
	missingRootFolders: number;
	storage: {
		movieBytes: number;
		tvBytes: number;
		musicBytes: number;
		totalBytes: number;
		freeBytes: number;
	};
	config: DashboardConfig;
}
