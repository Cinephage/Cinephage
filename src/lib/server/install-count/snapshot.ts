import { count, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { listNotificationAgents } from '#lib/server/notifications/core/registry.js';
import { listGraphicsCards } from '#lib/server/playback/graphics-cards.js';
import { getPlaybackSettings } from '#lib/server/settings/playback.js';
import { PROVIDER_IMPLEMENTATIONS } from '#lib/server/subtitles/types.js';
import { cleanHardwareName, readRuntimeInfo, readSystemInfo } from '#lib/server/system-info.js';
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
import { DOWNLOAD_CLIENT_IMPLEMENTATIONS } from '#lib/types/downloadClient.js';
import { LIVETV_PROVIDER_TYPES } from '#lib/types/livetv.js';
import type { GraphicsCard } from '#lib/types/playback.js';
import type {
	InstallCountPayload,
	TelemetryFeatures,
	TelemetryGpu,
	TelemetryGpuVendor,
	TelemetryPlayback
} from '#lib/shared/install-count.js';
import { buildBasePayload } from './payload.js';

function n(row: { n?: number | null } | undefined): number {
	return Number(row?.n ?? 0);
}

function withoutUnknown<T extends string>(
	values: Array<{ value: string | null }>,
	allowed: readonly T[],
	normalize?: (value: string) => string
): string[] {
	const allowedSet = new Set<string>(allowed);
	const found = new Set<string>();
	for (const row of values) {
		const raw = row.value?.trim().toLowerCase();
		if (!raw) continue;
		const value = normalize ? normalize(raw) : raw;
		if (allowedSet.has(value)) found.add(value);
	}
	return [...found].sort();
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
		db.selectDistinct({ value: downloadClients.implementation }).from(downloadClients),
		db
			.select({ type: mediaBrowserServers.serverType, n: count() })
			.from(mediaBrowserServers)
			.groupBy(mediaBrowserServers.serverType),
		db.selectDistinct({ value: subtitleProviders.implementation }).from(subtitleProviders),
		db.selectDistinct({ value: notificationConnections.provider }).from(notificationConnections),
		db.selectDistinct({ value: livetvAccounts.providerType }).from(livetvAccounts),
		db.select({ n: count() }).from(libraries).where(eq(libraries.mediaType, 'music')),
		db.select({ n: count() }).from(tracks)
	]);

	const network = networkRows[0];
	const usesServer = (type: 'jellyfin' | 'plex' | 'emby') =>
		Number(serverRows.find((row) => row.type === type)?.n ?? 0) > 0;

	return {
		cinephage_network: Boolean(network?.enabled && Number(network.hasKey)),
		indexers: n(indexerRows[0]) > 0,
		download_clients: withoutUnknown(
			downloadClientRows,
			DOWNLOAD_CLIENT_IMPLEMENTATIONS,
			(value) => (value === 'nzb-mount' ? 'sabnzbd' : value)
		),
		media_servers: {
			jellyfin: usesServer('jellyfin'),
			plex: usesServer('plex'),
			emby: usesServer('emby')
		},
		subtitles: withoutUnknown(subtitleProviderRows, PROVIDER_IMPLEMENTATIONS),
		notifications: withoutUnknown(
			notificationRows,
			listNotificationAgents().map((agent) => agent.id)
		),
		live_tv: withoutUnknown(liveTvAccountRows, LIVETV_PROVIDER_TYPES),
		music: n(musicLibraryRows[0]) > 0 || n(trackRows[0]) > 0
	};
}

function gpuVendor(card: GraphicsCard): TelemetryGpuVendor {
	if (card.encoder === 'nvenc') return 'nvidia';
	const name = card.name.toLowerCase();
	if (name.includes('intel')) return 'intel';
	if (name.includes('amd')) return 'amd';
	return 'other';
}

function gpuModel(card: GraphicsCard): string | null {
	const cleaned = cleanHardwareName(card.name);
	if (!cleaned || /^(intel|amd|nvidia|va-api)$/i.test(cleaned)) return null;
	return cleaned;
}

async function collectPlayback(): Promise<{
	playback: TelemetryPlayback;
	gpu: TelemetryGpu[];
}> {
	const settings = await getPlaybackSettings();
	let cards: GraphicsCard[] = [];
	try {
		cards = await listGraphicsCards(settings);
	} catch {
		// A failing probe must not stop the report.
	}
	return {
		playback: {
			transcode_acceleration: settings.transcodeAcceleration,
			hardware_decode: settings.transcodeHardwareDecode,
			hardware_tonemap: settings.transcodeHardwareTonemap,
			adaptive_bitrate: settings.adaptiveBitrate
		},
		gpu: cards.map((card) => ({
			vendor: gpuVendor(card),
			model: gpuModel(card),
			encoder: card.encoder,
			works: card.works,
			tonemap: card.tonemap
		}))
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
 * host/runtime/playback summary and allowlisted connected-service ids enter
 * the payload; no names, paths, titles, users or credentials are read.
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
	const [features, host, runtime, playbackInfo] = await Promise.all([
		collectFeatures(),
		readSystemInfo(),
		readRuntimeInfo(),
		collectPlayback()
	]);
	return {
		...base,
		system: { ...host, gpu: playbackInfo.gpu },
		runtime,
		playback: playbackInfo.playback,
		features
	};
}
