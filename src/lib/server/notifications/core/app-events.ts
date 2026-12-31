/**
 * App-event publishers - the only place that knows both a domain object and
 * the notification payload shape.
 *
 * Call sites stay one line (`void publishGrab(...)`), because resolving the
 * movie/series title, formatting quality and mapping request events is work
 * that belongs next to the event vocabulary, not in the importer.
 */

import { inArray, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	episodes,
	movies,
	requests,
	series,
	user
} from '#lib/server/db/schema.js';
import type { RequestNotificationEvent } from '#lib/server/requests/RequestNotificationService.js';
import type { MediaReport, MediaReportKind } from '#lib/shared/media-reports.js';
import { createChildLogger } from '#lib/logging/index.js';
import { getNotificationDeliveryService } from './delivery.js';
import { buildLink, libraryPath, tmdbPosterUrl } from './links.js';
import { formatBytes } from './render.js';
import {
	NOTIFICATION_HEALTH_SOURCE_LABELS,
	type NotificationEvent,
	type NotificationEpisodeRef,
	type NotificationHealthSource,
	type NotificationMediaRef
} from './events.js';

const logger = createChildLogger({ module: 'NotificationEvents', logDomain: 'system' });

interface QualityLike {
	resolution?: string | null;
	source?: string | null;
	modifier?: string | null;
	releaseGroup?: string | null;
}

export function formatQuality(quality: QualityLike | null | undefined): string | null {
	if (!quality) return null;
	const parts = [quality.resolution, quality.source, quality.modifier].filter(
		(part): part is string => Boolean(part)
	);
	return parts.length > 0 ? parts.join(' ') : null;
}

function swallow(event: NotificationEvent, run: Promise<void>): void {
	void run.catch((error) => {
		logger.warn(
			{ event, error: error instanceof Error ? error.message : String(error) },
			'[Notifications] Failed to publish event'
		);
	});
}

async function movieRef(movieId: string): Promise<NotificationMediaRef | null> {
	const [row] = await db
		.select({
			title: movies.title,
			year: movies.year,
			tmdbId: movies.tmdbId,
			posterPath: movies.posterPath
		})
		.from(movies)
		.where(eq(movies.id, movieId))
		.limit(1);
	return row
		? {
				type: 'movie',
				title: row.title,
				year: row.year,
				tmdbId: row.tmdbId,
				posterUrl: tmdbPosterUrl(row.posterPath)
			}
		: null;
}

async function albumRef(albumId: string): Promise<NotificationMediaRef | null> {
	const [row] = await db
		.select({
			title: albums.title,
			year: albums.year,
			mbid: albums.mbid,
			artistName: artists.name
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(albums.id, albumId))
		.limit(1);
	return row
		? {
				type: 'album',
				title: `${row.artistName} - ${row.title}`,
				year: row.year,
				mbid: row.mbid,
				posterUrl: null
			}
		: null;
}

async function seriesRef(seriesId: string): Promise<NotificationMediaRef | null> {
	const [row] = await db
		.select({
			title: series.title,
			year: series.year,
			tmdbId: series.tmdbId,
			tvdbId: series.tvdbId,
			posterPath: series.posterPath
		})
		.from(series)
		.where(eq(series.id, seriesId))
		.limit(1);
	return row
		? {
				type: 'series',
				title: row.title,
				year: row.year,
				tmdbId: row.tmdbId,
				tvdbId: row.tvdbId,
				posterUrl: tmdbPosterUrl(row.posterPath)
			}
		: null;
}

async function episodeRefs(episodeIds: string[] | undefined): Promise<NotificationEpisodeRef[]> {
	if (!episodeIds || episodeIds.length === 0) return [];
	const rows = await db
		.select({
			seasonNumber: episodes.seasonNumber,
			episodeNumber: episodes.episodeNumber,
			title: episodes.title
		})
		.from(episodes)
		.where(inArray(episodes.id, episodeIds))
		.orderBy(episodes.seasonNumber, episodes.episodeNumber);
	return rows.map((row) => ({
		seasonNumber: row.seasonNumber,
		episodeNumber: row.episodeNumber,
		title: row.title
	}));
}

/** A release was accepted and handed to a download client. */
export function publishGrab(params: {
	releaseName: string;
	movieId?: string | null;
	seriesId?: string | null;
	albumId?: string | null;
	episodeIds?: string[];
	seasonNumber?: number | null;
	quality?: QualityLike | null;
	indexerName?: string | null;
	isUpgrade?: boolean;
}): void {
	swallow(
		'grab',
		(async () => {
			const media = params.movieId
				? await movieRef(params.movieId)
				: params.seriesId
					? await seriesRef(params.seriesId)
					: params.albumId
						? await albumRef(params.albumId)
						: null;
			const refs = await episodeRefs(params.episodeIds);
			const episodeRefsFinal =
				refs.length === 0 && params.seasonNumber != null
					? [{ seasonNumber: params.seasonNumber, episodeNumber: 0 }]
					: refs;
			await getNotificationDeliveryService().publish('grab', {
				event: 'grab',
				media: media ?? undefined,
				episodes: episodeRefsFinal.length > 0 ? episodeRefsFinal : undefined,
				releaseName: params.releaseName,
				quality: formatQuality(params.quality),
				indexer: params.indexerName ?? null,
				link: media
					? await buildLink(
							libraryPath(
								media.type,
								(params.movieId ?? params.seriesId ?? params.albumId) as string
							)
						)
					: null,
				summary: params.isUpgrade
					? 'Upgrade release sent to the download client'
					: 'Release sent to the download client'
			});
		})()
	);
}

/** A file landed in the library, replacing an existing one on upgrade. */
export function publishImport(params: {
	mediaType: 'movie' | 'series' | 'album';
	mediaId: string;
	episodeIds?: string[];
	releaseName?: string | null;
	quality?: QualityLike | null;
	wasUpgrade?: boolean;
	/** What the user should know about this import, as in its history entry. */
	note?: string;
}): void {
	const withNote = (summary: string) => (params.note ? `${summary}\n${params.note}` : summary);
	swallow(
		params.wasUpgrade ? 'upgrade' : 'import',
		(async () => {
			const media =
				params.mediaType === 'movie'
					? await movieRef(params.mediaId)
					: params.mediaType === 'album'
						? await albumRef(params.mediaId)
						: await seriesRef(params.mediaId);
			const refs = await episodeRefs(params.episodeIds);
			const event: NotificationEvent = params.wasUpgrade ? 'upgrade' : 'import';
			await getNotificationDeliveryService().publish(event, {
				event,
				media: media ?? undefined,
				episodes: refs.length > 0 ? refs : undefined,
				releaseName: params.releaseName ?? null,
				quality: formatQuality(params.quality),
				link: media ? await buildLink(libraryPath(params.mediaType, params.mediaId)) : null,
				summary: withNote(
					params.mediaType === 'movie'
						? params.wasUpgrade
							? 'Movie upgraded in the library'
							: 'Movie imported into the library'
						: params.mediaType === 'album'
							? params.wasUpgrade
								? 'Album upgraded in the library'
								: 'Album imported into the library'
							: params.wasUpgrade
								? 'Episodes upgraded in the library'
								: 'Episodes imported into the library'
				)
			});
		})()
	);
}

/** Mapping from the in-app request feed's vocabulary to external events. */
const REQUEST_EVENT_MAP: Record<RequestNotificationEvent, NotificationEvent> = {
	request_pending: 'request_pending',
	request_approved_auto: 'request_approved',
	request_approved: 'request_approved',
	request_declined: 'request_declined',
	request_expired: 'request_expired',
	request_failed: 'request_failed',
	request_fulfilled: 'request_available'
};

const REQUEST_SUMMARY: Record<RequestNotificationEvent, string> = {
	request_pending: 'A new media request is waiting for approval',
	request_approved_auto: 'A media request was approved automatically',
	request_approved: 'A media request was approved',
	request_declined: 'A media request was declined',
	request_expired: 'A media request expired without a decision',
	request_failed: 'A media request failed',
	request_fulfilled: 'Requested media is now available'
};

interface RequestContext {
	requestedBy: string | null;
	tmdbId: number | null;
	mediaType: 'movie' | 'series' | null;
	posterUrl: string | null;
}

/**
 * One lookup gives the external payload what the in-app feed row already
 * carries: who asked, and which title (some request events omit the TMDB id).
 */
async function requestContext(requestId: string | undefined): Promise<RequestContext> {
	if (!requestId) return { requestedBy: null, tmdbId: null, mediaType: null, posterUrl: null };
	const [row] = await db
		.select({
			name: user.name,
			username: user.displayUsername,
			tmdbId: requests.tmdbId,
			mediaType: requests.mediaType,
			posterPath: requests.posterPath
		})
		.from(requests)
		.innerJoin(user, eq(requests.requestedBy, user.id))
		.where(eq(requests.id, requestId))
		.limit(1);
	if (!row) return { requestedBy: null, tmdbId: null, mediaType: null, posterUrl: null };
	return {
		requestedBy: row.name ?? row.username ?? null,
		tmdbId: row.tmdbId,
		mediaType: row.mediaType === 'series' ? 'series' : 'movie',
		posterUrl: tmdbPosterUrl(row.posterPath)
	};
}

/**
 * Mirrors one in-app request notification to external agents. Called from
 * RequestNotificationService alongside the durable feed row, so the two can
 * never drift: same event, same moment, same recipients rule.
 */
export function publishRequestEvent(
	event: RequestNotificationEvent,
	payload: Record<string, unknown>,
	requestId: string | undefined,
	recipientIds: string[]
): void {
	const externalEvent = REQUEST_EVENT_MAP[event];
	swallow(
		externalEvent,
		(async () => {
			const title = typeof payload.title === 'string' ? payload.title : null;
			const mediaType = payload.mediaType === 'series' ? 'series' : 'movie';
			const reason = typeof payload.reason === 'string' ? payload.reason : null;
			const context = await requestContext(requestId);
			const tmdbId =
				typeof payload.tmdbId === 'number'
					? payload.tmdbId
					: context.mediaType === mediaType
						? context.tmdbId
						: null;
			await getNotificationDeliveryService().publish(
				externalEvent,
				{
					event: externalEvent,
					media: title
						? { type: mediaType, title, tmdbId, posterUrl: context.posterUrl }
						: undefined,
					request: requestId
						? {
								id: requestId,
								requestedBy: context.requestedBy,
								status: typeof payload.status === 'string' ? payload.status : null,
								reason
							}
						: undefined,
					link: await buildLink('/requests'),
					summary: REQUEST_SUMMARY[event]
				},
				recipientIds
			);
		})()
	);
}

const REPORT_PROBLEM: Record<MediaReportKind, string> = {
	audio: 'Audio',
	subtitles: 'Subtitles',
	video: 'Video',
	wrong_content: 'Wrong content',
	playback: 'Playback',
	other: 'Other'
};

/** A problem was reported on a title, or an admin answered one. */
export function publishReportEvent(
	event: 'report_opened' | 'report_closed',
	report: MediaReport,
	recipientIds: string[]
): void {
	swallow(
		event,
		(async () => {
			await getNotificationDeliveryService().publish(
				event,
				{
					event,
					media: {
						type: report.mediaType,
						title: report.title,
						year: report.year,
						posterUrl: tmdbPosterUrl(report.posterPath)
					},
					episodes:
						report.seasonNumber !== null && report.episodeNumber !== null
							? [{ seasonNumber: report.seasonNumber, episodeNumber: report.episodeNumber }]
							: undefined,
					report: {
						problem: REPORT_PROBLEM[report.kind],
						reportedBy: report.reportedByName,
						message: event === 'report_opened' ? report.message : report.answer
					},
					link: await buildLink('/requests?view=reports'),
					summary:
						event === 'report_opened'
							? 'Someone reported a problem with a title'
							: report.status === 'resolved'
								? 'The problem you reported was fixed'
								: 'The problem you reported was closed without a change'
				},
				recipientIds
			);
		})()
	);
}

/** Titles the cleanup rules are about to delete, or just deleted. */
export function publishCleanupEvent(
	event: 'cleanup_scheduled' | 'cleanup_deleted',
	titles: { title: string; size: number; dueAt?: string }[]
): void {
	const LISTED = 10;
	swallow(
		event,
		(async () => {
			const names = titles.slice(0, LISTED).map(({ title }) => title);
			if (titles.length > LISTED) names.push(`and ${titles.length - LISTED} more`);
			const freed = formatBytes(titles.reduce((total, { size }) => total + size, 0));
			const first = titles
				.flatMap(({ dueAt }) => dueAt ?? [])
				.sort()
				.at(0);
			await getNotificationDeliveryService().publish(event, {
				event,
				link: await buildLink('/settings/library/cleanup'),
				summary:
					event === 'cleanup_scheduled'
						? `Deleted from ${first?.slice(0, 10)} on, unless somebody plays or keeps them (${freed}): ${names.join(', ')}`
						: `Deleted (${freed}): ${names.join(', ')}`
			});
		})()
	);
}

/**
 * A scheduled task threw. This is the *arr-style "something needs you" event:
 * a failed missing-search, indexer refresh or maintenance run otherwise only
 * shows up in Monitoring → Tasks, where nobody is looking.
 */
export function publishTaskFailed(params: {
	taskId: string;
	taskName: string;
	error: string;
}): void {
	swallow(
		'task_failed',
		(async () => {
			await getNotificationDeliveryService().publish('task_failed', {
				event: 'task_failed',
				task: { name: params.taskName, error: params.error },
				link: await buildLink('/settings/monitoring/tasks'),
				summary: `${params.taskName} failed`
			});
		})()
	);
}

/**
 * A download failed terminally - the client reported an error, recovery was
 * exhausted, or the import gave up. Callers fire it on the transition into
 * `failed` only, so a re-marked item does not notify twice.
 */
export function publishDownloadFailed(params: {
	title: string;
	movieId?: string | null;
	seriesId?: string | null;
	episodeIds?: string[] | null;
	quality?: QualityLike | null;
	indexerName?: string | null;
	clientName?: string | null;
	error?: string | null;
}): void {
	swallow(
		'download_failed',
		(async () => {
			const media = params.movieId
				? await movieRef(params.movieId)
				: params.seriesId
					? await seriesRef(params.seriesId)
					: null;
			const refs = await episodeRefs(params.episodeIds ?? undefined);
			await getNotificationDeliveryService().publish('download_failed', {
				event: 'download_failed',
				media: media ?? undefined,
				episodes: refs.length > 0 ? refs : undefined,
				releaseName: params.title,
				quality: formatQuality(params.quality),
				indexer: params.indexerName ?? null,
				download: { client: params.clientName ?? null, error: params.error ?? null },
				link: await buildLink('/activity'),
				summary: 'A download failed'
			});
		})()
	);
}

/** Where each health source is configured, for the notification's deep link. */
const HEALTH_SOURCE_PATHS: Record<NotificationHealthSource, string> = {
	indexer: '/settings/integrations/indexers',
	download_client: '/settings/integrations/download-clients',
	media_server: '/settings/integrations/media-browsers',
	subtitle_provider: '/settings/library/languages?tab=providers',
	livetv_account: '/settings/integrations/livetv?tab=accounts'
};

/** An integration crossed into an unhealthy state. */
export function publishHealthIssue(params: {
	source: NotificationHealthSource;
	name: string;
	message?: string | null;
}): void {
	swallow(
		'health_issue',
		(async () => {
			await getNotificationDeliveryService().publish('health_issue', {
				event: 'health_issue',
				health: { source: params.source, name: params.name, message: params.message ?? null },
				link: await buildLink(HEALTH_SOURCE_PATHS[params.source]),
				summary: `${NOTIFICATION_HEALTH_SOURCE_LABELS[params.source]} ${params.name} is failing`
			});
		})()
	);
}

/** A root folder's free space fell below the configured threshold. */
export function publishLowDiskSpace(params: {
	path: string;
	label?: string | null;
	freeBytes: number;
	totalBytes?: number | null;
	thresholdBytes: number;
}): void {
	swallow(
		'low_disk_space',
		(async () => {
			await getNotificationDeliveryService().publish('low_disk_space', {
				event: 'low_disk_space',
				disk: {
					path: params.path,
					label: params.label ?? null,
					freeBytes: params.freeBytes,
					totalBytes: params.totalBytes ?? null,
					thresholdBytes: params.thresholdBytes
				},
				link: await buildLink('/settings/library/libraries?tab=folders'),
				summary: `Root folder ${params.label ?? params.path} is running out of space`
			});
		})()
	);
}
