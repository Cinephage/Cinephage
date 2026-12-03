/** Exposes the Live TV lineup as an HDHomeRun-compatible tuner for Plex. */

import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { resolveChannelNumber } from '#lib/livetv/channel-number.js';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { resolveAppVersion } from '#lib/server/version.js';
import { getLiveTvExportBaseUrl, liveTvExportUrl } from './export-urls.js';
import { channelLineupService } from './lineup/ChannelLineupService.js';
import { getAdvertisedPlexStreamLimit } from './stream-limits.js';

const DEVICE_ID_SETTING = 'livetv_hdhomerun_device_id';

// From libhdhomerun's hdhomerun_discover_validate_device_id.
const DEVICE_ID_CHECKSUM_TABLE = [
	0xa, 0x5, 0xf, 0x6, 0x7, 0xc, 0x1, 0xb, 0x9, 0x2, 0x8, 0xd, 0x4, 0x3, 0xe, 0x0
];
const TUNER_USERNAME = 'tuner';
const BASIC_CHALLENGE = 'Basic realm="Cinephage Live TV"';
const NO_STORE = { 'Cache-Control': 'no-store' };

export function plexTunerAddress(baseUrl: string, apiKey: string): string {
	const base = new URL(baseUrl);
	const credentials = `${TUNER_USERNAME}:${encodeURIComponent(apiKey)}`;
	const path = base.pathname.replace(/\/+$/, '');
	// Plex's manual address field uses username:password@host:port for HTTP.
	if (base.protocol === 'http:') {
		return `${credentials}@${base.hostname}:${base.port || '80'}${path}`;
	}
	return `${base.protocol}//${credentials}@${base.host}${path}`;
}

export function tunerStreamingKey(authorization: string | null): string | null {
	const encoded = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(authorization ?? '')?.[1];
	if (!encoded) return null;

	const decoded = Buffer.from(encoded, 'base64').toString('utf8');
	const prefix = `${TUNER_USERNAME}:`;
	return decoded.startsWith(prefix) ? decoded.slice(prefix.length) || null : null;
}

export const tunerAuthErrorHeaders = { ...NO_STORE, 'WWW-Authenticate': BASIC_CHALLENGE };

function createDeviceId(): string {
	// The all-zero and all-F IDs are reserved.
	const prefix = crypto.randomInt(1, 0x0fffffff).toString(16).padStart(7, '0');
	let checksum = 0;
	for (const [index, digit] of [...prefix].entries()) {
		const nibble = Number.parseInt(digit, 16);
		checksum ^= index % 2 === 0 ? DEVICE_ID_CHECKSUM_TABLE[nibble] : nibble;
	}
	return `${prefix}${checksum.toString(16)}`.toUpperCase();
}

function getDeviceId(): string {
	const lookup = () => db.select().from(settings).where(eq(settings.key, DEVICE_ID_SETTING)).get();
	const existing = lookup();
	if (existing) return existing.value;

	db.insert(settings)
		.values({ key: DEVICE_ID_SETTING, value: createDeviceId() })
		.onConflictDoNothing()
		.run();
	return lookup()!.value;
}

export async function discoverTuner(request: Request): Promise<Response> {
	const baseUrl = await getLiveTvExportBaseUrl(request);
	return Response.json(
		{
			FriendlyName: 'Cinephage',
			// Match the discovery field Plex displays as "Golang" for Threadfin.
			Manufacturer: 'TypeScript',
			ModelNumber: 'Cinephage-Tuner',
			FirmwareName: 'cinephage-hdhomerun',
			FirmwareVersion: resolveAppVersion(),
			DeviceID: getDeviceId(),
			BaseURL: baseUrl,
			LineupURL: liveTvExportUrl(baseUrl, '/lineup.json'),
			TunerCount: getAdvertisedPlexStreamLimit()
		},
		{ headers: NO_STORE }
	);
}

export function getTunerLineupStatus(): Response {
	return Response.json(
		{ ScanInProgress: 0, ScanPossible: 0, Source: 'Cable', SourceList: ['Cable'] },
		{ headers: NO_STORE }
	);
}

export async function getTunerLineup(request: Request, apiKey: string | null): Promise<Response> {
	// Only the streaming key verified by the request hook may be embedded.
	if (!apiKey) return new Response(null, { status: 401, headers: tunerAuthErrorHeaders });

	const [baseUrl, lineup] = await Promise.all([
		getLiveTvExportBaseUrl(request),
		channelLineupService.getLineup()
	]);
	return Response.json(
		lineup.map((item) => ({
			GuideNumber: String(
				resolveChannelNumber({
					channelNumber: item.channelNumber,
					providerNumber: item.channel.number,
					position: item.position
				})
			),
			GuideName: item.displayName,
			URL: liveTvExportUrl(baseUrl, `/api/livetv/stream/${item.id}.ts`, apiKey)
		})),
		{ headers: NO_STORE }
	);
}
