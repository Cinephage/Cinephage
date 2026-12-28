/**
 * Radarr/Sonarr-compatible `downloadclient` response.
 *
 * Field set confirmed against DownloadClientResource in Radarr/Sonarr's
 * actual openapi.json, backed by Cinephage's real `download_clients`
 * table. This isn't just Radarr/Sonarr-web-UI config surface: arr clients
 * (Seerr's download tracker) use `protocol` and `removeCompletedDownloads`
 * to interpret an item disappearing from `/queue` - without this endpoint
 * they can't tell "completed and removed by the client" from anything
 * else, which is what broke completion status tracking.
 */

import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import { downloadClients } from '#lib/server/db/schema.js';
import {
	getDownloadClientManager,
	usesPasswordAsApiKey
} from '#lib/server/downloadClients/DownloadClientManager.js';
import { isAutoSearchGloballyPaused } from '#lib/server/monitoring/global-search-pause.js';
import { getEntityIdForArrId, getOrAssignArrId } from './ArrIdMappingService.js';
import type { ArrAppName } from './systemStatus.js';

// -> DownloadProtocol enum (unknown | usenet | torrent). Same convention as
// queue.ts/blocklist.ts/history.ts: debrid is torrent-sourced content
// fetched via a debrid provider rather than a local client, so it maps to
// 'torrent'.
const PROTOCOL_MAP: Record<string, string> = {
	qbittorrent: 'torrent',
	transmission: 'torrent',
	deluge: 'torrent',
	rtorrent: 'torrent',
	realdebrid: 'torrent',
	torbox: 'torrent',
	debridlink: 'torrent',
	alldebrid: 'torrent',
	premiumize: 'torrent',
	sabnzbd: 'usenet',
	nzbget: 'usenet'
};

const IMPLEMENTATION_NAME_MAP: Record<string, string> = {
	qbittorrent: 'qBittorrent',
	transmission: 'Transmission',
	deluge: 'Deluge',
	rtorrent: 'rTorrent',
	sabnzbd: 'Sabnzbd',
	nzbget: 'NZBGet',
	realdebrid: 'Real-Debrid',
	torbox: 'TorBox',
	debridlink: 'Debrid-Link',
	alldebrid: 'AllDebrid',
	premiumize: 'Premiumize'
};

type DownloadClientRow = typeof downloadClients.$inferSelect;

/** What Radarr/Sonarr send in place of a stored secret. */
const MASKED_SECRET = '********';

/**
 * The client's settings under the names Radarr/Sonarr use. A client that is a
 * download client itself reads the category here, and tests the
 * client with a changed `urlBase` to learn whether it is the one meant.
 */
function buildFields(row: DownloadClientRow, appName: ArrAppName) {
	const secret = row.password ? MASKED_SECRET : '';
	const settings: Record<string, unknown> = {
		host: row.host,
		port: row.port,
		useSsl: row.useSsl ?? false,
		urlBase: row.urlBase ?? '',
		...(usesPasswordAsApiKey(row.implementation)
			? { apiKey: secret }
			: { username: row.username ?? '', password: secret }),
		...(appName === 'Radarr'
			? { movieCategory: row.movieCategory ?? '' }
			: { tvCategory: row.tvCategory ?? '' })
	};
	return Object.entries(settings).map(([name, value], order) => ({ order, name, value }));
}

async function toResource(
	row: DownloadClientRow,
	appName: ArrAppName
): Promise<Record<string, unknown>> {
	return {
		id: await getOrAssignArrId('downloadClient', row.id),
		name: row.name,
		fields: buildFields(row, appName),
		implementationName: IMPLEMENTATION_NAME_MAP[row.implementation] ?? row.implementation,
		implementation: row.implementation,
		configContract: `${row.implementation}Settings`,
		infoLink: null,
		message: { message: null, type: 'info' },
		tags: [],
		enable: row.enabled ?? true,
		protocol: PROTOCOL_MAP[row.implementation] ?? 'unknown',
		// Real Radarr/Sonarr use this to order multiple clients of the same
		// protocol - Cinephage has no equivalent ranking concept, so every
		// client reports the same neutral priority.
		priority: 1,
		// Standard torrent/usenet clients (qBittorrent, SABnzbd, ...) leave
		// completed items visible until the user removes them - Cinephage
		// doesn't track a "remove after completion" setting for those, so
		// false is the accurate default. Debrid clients do have a real
		// equivalent (removeAfterImport), which we use when present.
		removeCompletedDownloads: row.removeAfterImport ?? false,
		removeFailedDownloads: false
	};
}

export async function buildDownloadClients(
	appName: ArrAppName
): Promise<Record<string, unknown>[]> {
	const rows = await db.select().from(downloadClients);
	return Promise.all(rows.map((row) => toResource(row, appName)));
}

async function findRow(arrId: number): Promise<DownloadClientRow | undefined> {
	const id = await getEntityIdForArrId('downloadClient', arrId);
	if (!id) return undefined;
	const [row] = await db.select().from(downloadClients).where(eq(downloadClients.id, id)).limit(1);
	return row;
}

export async function buildDownloadClientByArrId(
	arrId: number,
	appName: ArrAppName
): Promise<Record<string, unknown> | undefined> {
	const row = await findRow(arrId);
	return row && toResource(row, appName);
}

const testSchema = z.object({
	id: z.number().int().positive(),
	fields: z.array(z.object({ name: z.string(), value: z.unknown().optional() })).default([])
});
const settingsSchema = z.object({
	host: z.string().min(1).optional(),
	port: z.number().int().min(1).max(65535).optional(),
	useSsl: z.boolean().optional(),
	urlBase: z.string().max(200).nullish()
});

const failure = (errorMessage: string) => ({
	status: 400,
	body: [{ propertyName: '', errorMessage, severity: 'error' }]
});

/**
 * `POST downloadclient/test` - test a stored client, with the settings the
 * caller sent in place of the stored ones. Only the address may differ, and
 * the stored secret goes to no other server than its own. The result does not
 * count for the client's health: what was tested may not be what is stored.
 */
export async function testDownloadClientFromArr(
	body: unknown
): Promise<{ status: number; body: unknown }> {
	const parsed = testSchema.safeParse(body);
	if (!parsed.success) return failure('A stored download client is required');

	const row = await findRow(parsed.data.id);
	if (!row) return { status: 404, body: { message: 'Download client not found' } };

	const settings = settingsSchema.safeParse(
		Object.fromEntries(parsed.data.fields.map(({ name, value }) => [name, value]))
	);
	if (!settings.success) return failure('Invalid download client settings');

	const { host, port, useSsl, urlBase } = settings.data;
	if (
		(host ?? row.host) !== row.host ||
		(port ?? row.port) !== row.port ||
		(useSsl ?? row.useSsl ?? false) !== (row.useSsl ?? false)
	) {
		return failure('Only the URL base of a stored download client can be changed for a test');
	}

	const result = await getDownloadClientManager().testClientWithCredentialFallback(
		row.id,
		{ urlBase: urlBase ?? undefined },
		{ recordHealth: false }
	);
	return result.success
		? { status: 200, body: {} }
		: failure(result.error ?? 'Unable to connect to the download client');
}

/**
 * `config/downloadclient` - how downloads are handled once the client is done
 * with them. Clients read `autoRedownloadFailed` to tell whether a request whose
 * download failed is still being worked on. Field set of
 * DownloadClientConfigResource; Cinephage has no such settings, so these are
 * the values of what it does.
 */
export async function buildDownloadClientConfig(
	appName: ArrAppName
): Promise<Record<string, unknown>> {
	return {
		id: 1,
		downloadClientWorkingFolders: '',
		enableCompletedDownloadHandling: true,
		// In minutes, and 1 is the least Radarr knows; Sonarr has no such field.
		...(appName === 'Radarr' ? { checkForFinishedDownloadInterval: 1 } : {}),
		// A failed automatic grab is searched again, one the user picked is not
		// (DownloadMonitorService.researchAfterFailure).
		autoRedownloadFailed: !(await isAutoSearchGloballyPaused()),
		autoRedownloadFailedFromInteractiveSearch: false
	};
}
