import { and, count, eq, gte, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	cleanupRules,
	cinephageApiConfig,
	downloadClients,
	downloadHistory,
	episodes,
	indexers,
	libraries,
	livetvAccounts,
	livetvChannels,
	mediaBrowserServers,
	movies,
	notificationConnections,
	playbackProgress,
	requests,
	series,
	smartLists,
	subtitleProviders,
	tracks,
	user,
	watchlistAccounts
} from '#lib/server/db/schema.js';
import type {
	InstallCountPayload,
	TelemetryActivity,
	TelemetryCatalog,
	TelemetryFeatures,
	TelemetryLibraries,
	TelemetrySections,
	TelemetryUsers
} from '#lib/shared/install-count.js';
import {
	bucketActivity,
	bucketAdmins,
	bucketCatalog,
	bucketLibraries,
	bucketMediaServers,
	bucketSmall,
	bucketUsers,
	buildBasePayload
} from './payload.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function n(row: { n?: number | null } | undefined): number {
	return Number(row?.n ?? 0);
}

async function collectUsers(now: Date): Promise<TelemetryUsers> {
	const since = new Date(now.getTime() - WEEK_MS).toISOString();
	const [[usersRow], [activeRow]] = await Promise.all([
		db
			.select({
				total: count(),
				admins: count(sql`CASE WHEN ${user.role} = 'admin' THEN 1 END`)
			})
			.from(user),
		db.select({ n: count() }).from(user).where(gte(user.lastActiveAt, since))
	]);
	return {
		total: bucketUsers(Number(usersRow?.total ?? 0)),
		admins: bucketAdmins(Number(usersRow?.admins ?? 0)),
		active_7d: bucketUsers(n(activeRow))
	};
}

async function collectLibraries(): Promise<TelemetryLibraries> {
	const [movieRows, tvRows, musicRows] = await Promise.all([
		db.select({ n: count() }).from(libraries).where(eq(libraries.mediaType, 'movie')),
		db.select({ n: count() }).from(libraries).where(eq(libraries.mediaType, 'tv')),
		db.select({ n: count() }).from(libraries).where(eq(libraries.mediaType, 'music'))
	]);
	return {
		movie: bucketLibraries(n(movieRows[0])),
		tv: bucketLibraries(n(tvRows[0])),
		music: bucketLibraries(n(musicRows[0]))
	};
}

async function collectCatalog(): Promise<TelemetryCatalog> {
	const [[movieRow], [seriesRow], [episodeRow], [albumRow], [trackRow]] = await Promise.all([
		db.select({ n: count() }).from(movies),
		db.select({ n: count() }).from(series),
		db.select({ n: count() }).from(episodes),
		db.select({ n: count() }).from(albums),
		db.select({ n: count() }).from(tracks)
	]);
	return {
		movies: bucketCatalog(n(movieRow)),
		series: bucketCatalog(n(seriesRow)),
		episodes: bucketCatalog(n(episodeRow)),
		albums: bucketCatalog(n(albumRow)),
		tracks: bucketCatalog(n(trackRow))
	};
}

async function collectFeatures(now: Date): Promise<TelemetryFeatures> {
	const since = new Date(now.getTime() - WEEK_MS).toISOString();
	const [
		networkRows,
		indexerRows,
		downloadClientRows,
		serverRows,
		subtitleProviderRows,
		notificationRows,
		liveTvAccountRows,
		liveTvChannelRows,
		musicLibraryRows,
		trackRows,
		requestRows,
		watchlistRows,
		smartListRows,
		cleanupRuleRows
	] = await Promise.all([
		db
			.select({
				enabled: cinephageApiConfig.enabled,
				hasKey: sql<number>`CASE WHEN ${cinephageApiConfig.apiKey} IS NOT NULL AND ${cinephageApiConfig.apiKey} <> '' THEN 1 ELSE 0 END`
			})
			.from(cinephageApiConfig)
			.where(eq(cinephageApiConfig.id, 1)),
		db.select({ n: count() }).from(indexers),
		db.select({ n: count() }).from(downloadClients),
		db
			.select({ type: mediaBrowserServers.serverType, n: count() })
			.from(mediaBrowserServers)
			.groupBy(mediaBrowserServers.serverType),
		db.select({ n: count() }).from(subtitleProviders),
		db.select({ n: count() }).from(notificationConnections),
		db.select({ n: count() }).from(livetvAccounts),
		db.select({ n: count() }).from(livetvChannels),
		db.select({ n: count() }).from(libraries).where(eq(libraries.mediaType, 'music')),
		db.select({ n: count() }).from(tracks),
		db.select({ n: count() }).from(requests).where(gte(requests.createdAt, since)),
		db.select({ n: count() }).from(watchlistAccounts),
		db.select({ n: count() }).from(smartLists),
		db.select({ n: count() }).from(cleanupRules)
	]);

	const network = networkRows[0];
	const serverCount = (type: 'jellyfin' | 'plex' | 'emby') =>
		Number(serverRows.find((row) => row.type === type)?.n ?? 0);

	return {
		cinephage_network:
			!network || !network.enabled ? 'off' : Number(network.hasKey) ? 'registered' : 'on',
		indexers: bucketSmall(n(indexerRows[0])),
		download_clients: bucketSmall(n(downloadClientRows[0])),
		media_servers: {
			jellyfin: bucketMediaServers(serverCount('jellyfin')),
			plex: bucketMediaServers(serverCount('plex')),
			emby: bucketMediaServers(serverCount('emby'))
		},
		subtitles_providers: bucketSmall(n(subtitleProviderRows[0])),
		notifications: bucketSmall(n(notificationRows[0])),
		live_tv_accounts: bucketSmall(n(liveTvAccountRows[0])),
		live_tv_channels: bucketCatalog(n(liveTvChannelRows[0])),
		music: n(musicLibraryRows[0]) > 0 || n(trackRows[0]) > 0,
		requests_7d: bucketActivity(n(requestRows[0])),
		watchlists: bucketSmall(n(watchlistRows[0])),
		smart_lists: bucketSmall(n(smartListRows[0])),
		cleanup_rules: bucketSmall(n(cleanupRuleRows[0]))
	};
}

async function collectActivity(now: Date): Promise<TelemetryActivity> {
	const since = new Date(now.getTime() - WEEK_MS).toISOString();
	const [[downloadRow], [playRow]] = await Promise.all([
		db
			.select({ n: count() })
			.from(downloadHistory)
			.where(
				and(
					eq(downloadHistory.status, 'imported'),
					sql`COALESCE(${downloadHistory.importedAt}, ${downloadHistory.completedAt}, ${downloadHistory.createdAt}) >= ${since}`
				)
			),
		db.select({ n: count() }).from(playbackProgress).where(gte(playbackProgress.updatedAt, since))
	]);
	return {
		downloads_7d: bucketActivity(n(downloadRow)),
		plays_7d: bucketActivity(n(playRow))
	};
}

export interface BuildTelemetryPayloadOptions {
	now: Date;
	installedAt: Date | null;
	installId?: string | null;
	sections: TelemetrySections;
	reportId?: string;
}

/**
 * Build the exact telemetry message from local data. Only the enabled
 * sections are queried and included; no names, paths, titles or credentials
 * enter the payload.
 */
export async function buildTelemetryPayload(
	options: BuildTelemetryPayloadOptions
): Promise<InstallCountPayload> {
	const base = buildBasePayload(
		options.installedAt,
		options.now,
		options.installId,
		options.reportId
	);
	const [users, libraries, catalog, features, activity] = await Promise.all([
		options.sections.users ? collectUsers(options.now) : Promise.resolve(undefined),
		options.sections.libraries ? collectLibraries() : Promise.resolve(undefined),
		options.sections.catalog ? collectCatalog() : Promise.resolve(undefined),
		options.sections.features ? collectFeatures(options.now) : Promise.resolve(undefined),
		options.sections.activity ? collectActivity(options.now) : Promise.resolve(undefined)
	]);

	return {
		...base,
		...(users ? { users } : {}),
		...(libraries ? { libraries } : {}),
		...(catalog ? { catalog } : {}),
		...(features ? { features } : {}),
		...(activity ? { activity } : {})
	};
}
