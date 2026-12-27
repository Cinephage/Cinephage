import { count, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { readSystemInfo } from '#lib/server/system-info.js';
import {
	cinephageApiConfig,
	downloadClients,
	indexers,
	libraries,
	livetvAccounts,
	mediaBrowserServers,
	notificationConnections,
	subtitleProviders,
	tracks
} from '#lib/server/db/schema.js';
import type { InstallCountPayload, TelemetryFeatures } from '#lib/shared/install-count.js';
import { buildBasePayload } from './payload.js';

function n(row: { n?: number | null } | undefined): number {
	return Number(row?.n ?? 0);
}

async function collectFeatures(): Promise<TelemetryFeatures> {
	const [
		networkRows,
		indexerRows,
		downloadClientRows,
		serverRows,
		subtitleProviderRows,
		notificationRows,
		liveTvAccountRows,
		musicLibraryRows,
		trackRows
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
		db.select({ n: count() }).from(libraries).where(eq(libraries.mediaType, 'music')),
		db.select({ n: count() }).from(tracks)
	]);

	const network = networkRows[0];
	const usesServer = (type: 'jellyfin' | 'plex' | 'emby') =>
		Number(serverRows.find((row) => row.type === type)?.n ?? 0) > 0;

	return {
		cinephage_network: Boolean(network?.enabled && Number(network.hasKey)),
		indexers: n(indexerRows[0]) > 0,
		download_clients: n(downloadClientRows[0]) > 0,
		media_servers: {
			jellyfin: usesServer('jellyfin'),
			plex: usesServer('plex'),
			emby: usesServer('emby')
		},
		subtitles: n(subtitleProviderRows[0]) > 0,
		notifications: n(notificationRows[0]) > 0,
		live_tv: n(liveTvAccountRows[0]) > 0,
		music: n(musicLibraryRows[0]) > 0 || n(trackRows[0]) > 0
	};
}

export interface BuildTelemetryPayloadOptions {
	now: Date;
	installedAt: Date | null;
	installId?: string | null;
	reportId?: string;
}

/**
 * Build the exact telemetry message from local data. Only install metadata,
 * host hardware/OS family and whether connected services or features are in
 * use enter the payload; no names, paths, titles, users or credentials are read.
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
	const [system, features] = await Promise.all([readSystemInfo(), collectFeatures()]);
	return { ...base, system, features };
}
