/**
 * Notification event vocabulary.
 *
 * This is the *contract between the app's domain and every external agent*.
 * Adding an event means adding a member here plus a rendering case in
 * `render.ts` and a publisher call site - never a new branch in a provider.
 */

export const NOTIFICATION_EVENTS = [
	'grab',
	'import',
	'upgrade',
	'request_pending',
	'request_approved',
	'request_declined',
	'request_available',
	'request_failed',
	'request_expired',
	'report_opened',
	'report_closed',
	'task_failed',
	'download_failed',
	'health_issue',
	'low_disk_space',
	'cleanup_scheduled',
	'cleanup_deleted',
	'test'
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** Wildcard stored in a connection's event list: receive everything. */
export const ALL_EVENTS = '*';

/** Events an admin can subscribe a connection to (test is never selectable). */
export const SUBSCRIBABLE_EVENTS = NOTIFICATION_EVENTS.filter(
	(event): event is Exclude<NotificationEvent, 'test'> => event !== 'test'
);

/**
 * Events about one person's own things, which a personal connection can carry.
 * The rest describe the instance and stay with the admin's connections.
 */
export const PERSONAL_EVENTS = [
	'request_approved',
	'request_declined',
	'request_available',
	'request_expired',
	'report_closed'
] as const satisfies readonly NotificationEvent[];

/** What an admin is told about on top: things that need someone to act. */
export const PERSONAL_ADMIN_EVENTS = [
	'request_pending',
	'request_failed',
	'report_opened'
] as const satisfies readonly NotificationEvent[];

export type NotificationEventKey = (typeof NOTIFICATION_EVENTS)[number];

export interface NotificationMediaRef {
	type: 'movie' | 'series' | 'album';
	title: string;
	year?: number | null;
	tmdbId?: number | null;
	tvdbId?: number | null;
	/** Absolute poster URL, when the provider gave us a path. */
	posterUrl?: string | null;
	/** MusicBrainz id for an album; video refs leave it null. */
	mbid?: string | null;
}

export interface NotificationEpisodeRef {
	seasonNumber: number;
	episodeNumber: number;
	title?: string | null;
}

export interface NotificationRequestRef {
	id: string;
	/** Display name of the user who submitted the request, when known. */
	requestedBy?: string | null;
	status?: string | null;
	reason?: string | null;
}

/** Context for a problem reported on a title. */
export interface NotificationReportRef {
	/** Human label of the kind of problem, e.g. "Subtitles". */
	problem: string;
	reportedBy?: string | null;
	/** What the reporter wrote, or the admin's answer once closed. */
	message?: string | null;
}

/** Context for a scheduled task that failed. */
export interface NotificationTaskRef {
	/** Human label, e.g. "Missing Content Search". */
	name: string;
	error?: string | null;
}

/** Context for a download that failed in the queue. */
export interface NotificationDownloadRef {
	/** Download client display name, when known. */
	client?: string | null;
	error?: string | null;
}

/** The kinds of integration a `health_issue` can be about. */
export const NOTIFICATION_HEALTH_SOURCES = [
	'indexer',
	'download_client',
	'media_server',
	'subtitle_provider',
	'livetv_account'
] as const;

export type NotificationHealthSource = (typeof NOTIFICATION_HEALTH_SOURCES)[number];

/** Human label per health source, as used in notification titles and fields. */
export const NOTIFICATION_HEALTH_SOURCE_LABELS: Record<NotificationHealthSource, string> = {
	indexer: 'Indexer',
	download_client: 'Download client',
	media_server: 'Media server',
	subtitle_provider: 'Subtitle provider',
	livetv_account: 'Live TV account'
};

/** Context for an integration that became unhealthy. */
export interface NotificationHealthRef {
	source: NotificationHealthSource;
	/** Display name of the integration. */
	name: string;
	message?: string | null;
}

/** Context for a root folder that ran low on free space. */
export interface NotificationDiskRef {
	path: string;
	label?: string | null;
	freeBytes: number;
	totalBytes?: number | null;
	thresholdBytes: number;
}

/**
 * Everything an agent can be told about an event. Providers receive only the
 * rendered message; the payload is kept for the delivery log and for agents
 * that need structured data (the generic webhook).
 */
export interface NotificationPayload {
	event: NotificationEvent;
	media?: NotificationMediaRef;
	episodes?: NotificationEpisodeRef[];
	releaseName?: string | null;
	quality?: string | null;
	indexer?: string | null;
	request?: NotificationRequestRef;
	/** Present for `report_opened` and `report_closed`. */
	report?: NotificationReportRef;
	/** Present for `task_failed`. */
	task?: NotificationTaskRef;
	/** Present for `download_failed`. */
	download?: NotificationDownloadRef;
	/** Present for `health_issue`. */
	health?: NotificationHealthRef;
	/** Present for `low_disk_space`. */
	disk?: NotificationDiskRef;
	/** Deep link into the app (absolute URL when a base URL is configured). */
	link?: string | null;
	/** Caller-supplied one-line summary, appended to the rendered body. */
	summary?: string | null;
	occurredAt?: string;
}
