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
import {
	orderOmittedTelemetryFields,
	type InstallCountPayload,
	type TelemetryFeatures,
	type TelemetryGpu,
	type TelemetryGpuVendor,
	type TelemetryOmittableField,
	type TelemetryPlayback,
	type TelemetryRuntime,
	type TelemetrySystem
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

async function collectFeatures(): Promise<Required<TelemetryFeatures>> {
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
		// Every install has the built-in Cinephage Library row, so it says nothing.
		db.select({ n: count() }).from(indexers).where(eq(indexers.isBuiltIn, false)),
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

async function collectPlayback(omitted: Set<TelemetryOmittableField>): Promise<{
	playback: Required<TelemetryPlayback>;
	gpu: TelemetryGpu[];
}> {
	const settings = await getPlaybackSettings();
	let cards: GraphicsCard[] = [];
	if (!omitted.has('system.gpu')) {
		try {
			cards = await listGraphicsCards(settings);
		} catch {
			// A failing probe must not stop the report.
		}
	}
	return {
		playback: {
			// The counter does not know Quick Sync, which works on top of VA-API.
			transcode_acceleration:
				settings.transcodeAcceleration === 'qsv' ? 'vaapi' : settings.transcodeAcceleration,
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
	installId: string;
	reportId?: string;
	/** Optional rows the administrator asked to leave out. */
	omitted?: readonly string[];
}

/**
 * Build the exact telemetry message from local data. Only install metadata,
 * host/runtime/playback summary and allowlisted connected-service ids enter
 * the payload; omitted rows are left out and named in `omitted`. No names,
 * paths, titles, users or credentials are read.
 */
export async function buildTelemetryPayload(
	options: BuildTelemetryPayloadOptions
): Promise<InstallCountPayload> {
	const omitted = orderOmittedTelemetryFields(options.omitted ?? []);
	const leftOut = new Set<TelemetryOmittableField>(omitted);
	const include = (field: TelemetryOmittableField) => !leftOut.has(field);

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
		collectPlayback(leftOut)
	]);

	const system: TelemetrySystem = {};
	if (include('system.os')) {
		system.distro = host.distro;
		system.os_version = host.os_version;
	}
	if (include('system.kernel')) system.kernel = host.kernel;
	if (include('system.cpu_model')) system.cpu_model = host.cpu_model;
	if (include('system.cores')) system.cores = host.cores;
	if (include('system.memory_gb')) system.memory_gb = host.memory_gb;
	if (include('system.gpu')) system.gpu = playbackInfo.gpu;

	const runtimeOut: TelemetryRuntime = {};
	if (include('runtime.node')) runtimeOut.node = runtime.node;
	if (include('runtime.ffmpeg')) runtimeOut.ffmpeg = runtime.ffmpeg;
	if (include('runtime.database_schema_version')) {
		runtimeOut.database_schema_version = runtime.database_schema_version;
	}

	const playback: TelemetryPlayback = {};
	if (include('playback.transcode_acceleration')) {
		playback.transcode_acceleration = playbackInfo.playback.transcode_acceleration;
	}
	if (include('playback.hardware_decode')) {
		playback.hardware_decode = playbackInfo.playback.hardware_decode;
	}
	if (include('playback.hardware_tonemap')) {
		playback.hardware_tonemap = playbackInfo.playback.hardware_tonemap;
	}
	if (include('playback.adaptive_bitrate')) {
		playback.adaptive_bitrate = playbackInfo.playback.adaptive_bitrate;
	}

	const featuresOut: TelemetryFeatures = {};
	if (include('features.cinephage_network')) {
		featuresOut.cinephage_network = features.cinephage_network;
	}
	if (include('features.indexers')) featuresOut.indexers = features.indexers;
	if (include('features.download_clients')) {
		featuresOut.download_clients = features.download_clients;
	}
	if (include('features.media_servers')) featuresOut.media_servers = features.media_servers;
	if (include('features.subtitles')) featuresOut.subtitles = features.subtitles;
	if (include('features.notifications')) featuresOut.notifications = features.notifications;
	if (include('features.live_tv')) featuresOut.live_tv = features.live_tv;
	if (include('features.music')) featuresOut.music = features.music;

	const payload: InstallCountPayload = { ...base };
	if (omitted.length) payload.omitted = omitted;
	if (Object.keys(system).length) payload.system = system;
	if (Object.keys(runtimeOut).length) payload.runtime = runtimeOut;
	if (Object.keys(playback).length) payload.playback = playback;
	if (Object.keys(featuresOut).length) payload.features = featuresOut;
	return payload;
}
