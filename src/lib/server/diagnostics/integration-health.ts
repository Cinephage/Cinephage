/**
 * One view of every integration's health, read from the state each subsystem
 * already persists (indexer_status, download_clients.health, the last test of
 * media servers, Usenet servers and Live TV accounts, notification delivery
 * failures, subtitle provider failures). Nothing here probes anything on its
 * own: `listIntegrationHealth` only reads, and `testIntegration` runs the same
 * test the integration's own settings page runs, so its result is recorded the
 * way that test already records it.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	downloadClients,
	indexerStatus,
	indexers,
	livetvAccounts,
	mediaBrowserServers,
	nntpServers,
	notificationConnections,
	subtitleProviders
} from '#lib/server/db/schema.js';

export const INTEGRATION_KINDS = [
	'indexer',
	'download-client',
	'media-server',
	'notification',
	'usenet-server',
	'subtitle-provider',
	'livetv-account'
] as const;

export type IntegrationKind = (typeof INTEGRATION_KINDS)[number];

/**
 * `untested`: the integration has an explicit test and it has never run.
 * `disabled`: switched off by the admin; its last state is still shown.
 */
export type IntegrationStatus = 'healthy' | 'warning' | 'failing' | 'disabled' | 'untested';

export interface IntegrationHealth {
	kind: IntegrationKind;
	id: string;
	name: string;
	/** Implementation or provider type, e.g. `qbittorrent`, `jellyfin`, `xstream`. */
	type: string | null;
	enabled: boolean;
	status: IntegrationStatus;
	/** What `status` was before `disabled` overrode it, so a disabled row still says what it last saw. */
	lastKnownStatus: Exclude<IntegrationStatus, 'disabled'>;
	lastCheckedAt: string | null;
	lastSuccessAt: string | null;
	lastError: string | null;
	consecutiveFailures: number | null;
	settingsHref: string;
}

export interface IntegrationTestResult {
	success: boolean;
	error?: string;
	durationMs: number;
}

const SETTINGS_HREF: Record<IntegrationKind, string> = {
	indexer: '/settings/integrations/indexers',
	'download-client': '/settings/integrations/download-clients',
	'media-server': '/settings/integrations/media-browsers',
	notification: '/settings/integrations/notifications',
	'usenet-server': '/settings/integrations/nntp-servers',
	'subtitle-provider': '/settings/library/languages?tab=providers',
	'livetv-account': '/settings/integrations/livetv?tab=accounts'
};

export function isIntegrationKind(value: string): value is IntegrationKind {
	return (INTEGRATION_KINDS as readonly string[]).includes(value);
}

function latest(...dates: Array<string | null | undefined>): string | null {
	let best: string | null = null;
	let bestTime = -Infinity;
	for (const date of dates) {
		if (!date) continue;
		const time = Date.parse(date);
		if (Number.isNaN(time)) continue;
		if (time > bestTime) {
			best = date;
			bestTime = time;
		}
	}
	return best;
}

function isFuture(date: string | null | undefined, now: number): boolean {
	if (!date) return false;
	const time = Date.parse(date);
	return !Number.isNaN(time) && time > now;
}

type Base = Omit<IntegrationHealth, 'status' | 'kind' | 'settingsHref'>;

function finish(kind: IntegrationKind, base: Base): IntegrationHealth {
	return {
		...base,
		kind,
		status: base.enabled ? base.lastKnownStatus : 'disabled',
		settingsHref: SETTINGS_HREF[kind]
	};
}

// ---------------------------------------------------------------------------
// Normalizers: one per table, pure so they can be tested on plain rows.
// ---------------------------------------------------------------------------

export interface IndexerRow {
	id: string;
	name: string;
	definitionId: string | null;
	enabled: boolean | null;
	health: 'healthy' | 'warning' | 'failing' | 'disabled' | null;
	consecutiveFailures: number | null;
	isDisabled: boolean | null;
	disabledReason: string | null;
	lastSuccess: string | null;
	lastFailure: string | null;
	lastErrorMessage: string | null;
}

export function normalizeIndexer(row: IndexerRow): IntegrationHealth {
	let status: IntegrationHealth['lastKnownStatus'];
	if (row.isDisabled) {
		// A quota the indexer reported clears on its own; anything else is a real outage.
		status = row.disabledReason === 'quota_exceeded' ? 'warning' : 'failing';
	} else if (row.health === 'failing' || row.health === 'disabled') {
		status = 'failing';
	} else if (row.health === 'warning') {
		status = 'warning';
	} else {
		// No status row yet, or a healthy one: the tracker records real requests,
		// so "no failures recorded" is the best signal there is.
		status = 'healthy';
	}
	return finish('indexer', {
		id: row.id,
		name: row.name,
		type: row.definitionId,
		enabled: row.enabled !== false,
		lastKnownStatus: status,
		lastCheckedAt: latest(row.lastSuccess, row.lastFailure),
		lastSuccessAt: row.lastSuccess,
		lastError: status === 'healthy' ? null : row.lastErrorMessage,
		consecutiveFailures: row.consecutiveFailures ?? 0
	});
}

export interface DownloadClientRow {
	id: string;
	name: string;
	implementation: string | null;
	enabled: boolean | null;
	health: string | null;
	consecutiveFailures: number | null;
	lastSuccess: string | null;
	lastFailure: string | null;
	lastFailureMessage: string | null;
	lastCheckedAt: string | null;
}

export function normalizeDownloadClient(row: DownloadClientRow): IntegrationHealth {
	const neverChecked = !row.lastCheckedAt && !row.lastSuccess && !row.lastFailure;
	let status: IntegrationHealth['lastKnownStatus'];
	if (neverChecked) status = 'untested';
	else if (row.health === 'failing') status = 'failing';
	else if (row.health === 'warning') status = 'warning';
	else status = 'healthy';
	return finish('download-client', {
		id: row.id,
		name: row.name,
		type: row.implementation,
		enabled: row.enabled !== false,
		lastKnownStatus: status,
		lastCheckedAt: latest(row.lastCheckedAt, row.lastSuccess, row.lastFailure),
		lastSuccessAt: row.lastSuccess,
		lastError: status === 'warning' || status === 'failing' ? row.lastFailureMessage : null,
		consecutiveFailures: row.consecutiveFailures ?? 0
	});
}

/** Media servers and Usenet servers store the outcome of their last explicit test only. */
export interface TestedServerRow {
	id: string;
	name: string;
	type: string | null;
	enabled: boolean | null;
	lastTestedAt: string | null;
	testResult: string | null;
	testError: string | null;
}

export function normalizeTestedServer(
	kind: 'media-server' | 'usenet-server',
	row: TestedServerRow
): IntegrationHealth {
	let status: IntegrationHealth['lastKnownStatus'];
	if (row.testResult === 'success') status = 'healthy';
	else if (row.testResult === 'failed') status = 'failing';
	else status = 'untested';
	return finish(kind, {
		id: row.id,
		name: row.name,
		type: row.type,
		enabled: row.enabled !== false,
		lastKnownStatus: status,
		lastCheckedAt: row.lastTestedAt,
		lastSuccessAt: status === 'healthy' ? row.lastTestedAt : null,
		lastError: status === 'failing' ? row.testError : null,
		consecutiveFailures: null
	});
}

export interface NotificationRow {
	id: string;
	name: string;
	provider: string;
	enabled: boolean;
	consecutiveFailures: number;
	lastSuccessAt: string | null;
	lastAttemptAt: string | null;
	lastError: string | null;
}

export function normalizeNotification(row: NotificationRow): IntegrationHealth {
	let status: IntegrationHealth['lastKnownStatus'];
	if (!row.lastAttemptAt && !row.lastSuccessAt) status = 'untested';
	else if (row.consecutiveFailures === 0) status = 'healthy';
	// The backoff window running out does not mean the connection works again:
	// only a successful delivery resets the failure count.
	else status = 'failing';
	return finish('notification', {
		id: row.id,
		name: row.name,
		type: row.provider,
		enabled: row.enabled,
		lastKnownStatus: status,
		lastCheckedAt: latest(row.lastAttemptAt, row.lastSuccessAt),
		lastSuccessAt: row.lastSuccessAt,
		lastError: row.consecutiveFailures > 0 ? row.lastError : null,
		consecutiveFailures: row.consecutiveFailures
	});
}

export interface SubtitleProviderRow {
	id: string;
	name: string;
	implementation: string;
	enabled: boolean | null;
	consecutiveFailures: number | null;
	lastError: string | null;
	lastErrorAt: string | null;
	throttledUntil: string | null;
}

export function normalizeSubtitleProvider(
	row: SubtitleProviderRow,
	now = Date.now()
): IntegrationHealth {
	const failures = row.consecutiveFailures ?? 0;
	let status: IntegrationHealth['lastKnownStatus'];
	// The manager throttles a provider after any failure (an escalating backoff),
	// so a throttle with failures behind it is the failure itself. A throttle
	// with no failure recorded is a rate limit the provider announced, which
	// lifts by itself.
	if (failures > 0) status = 'failing';
	else if (isFuture(row.throttledUntil, now)) status = 'warning';
	else status = 'healthy';
	return finish('subtitle-provider', {
		id: row.id,
		name: row.name,
		type: row.implementation,
		enabled: row.enabled !== false,
		lastKnownStatus: status,
		// Subtitle providers record failures only, not successful calls.
		lastCheckedAt: row.lastErrorAt,
		lastSuccessAt: null,
		lastError: status === 'healthy' ? null : row.lastError,
		consecutiveFailures: failures
	});
}

export interface LiveTvAccountRow {
	id: string;
	name: string;
	providerType: string;
	enabled: boolean | null;
	lastTestedAt: string | null;
	lastTestSuccess: boolean | null;
	lastTestError: string | null;
	lastSyncAt: string | null;
	lastSyncError: string | null;
	syncStatus: string | null;
	lastEpgSyncAt: string | null;
	lastEpgSyncError: string | null;
}

export function normalizeLiveTvAccount(row: LiveTvAccountRow): IntegrationHealth {
	let status: IntegrationHealth['lastKnownStatus'];
	let lastError: string | null = null;
	if (row.lastTestSuccess === false) {
		status = 'failing';
		lastError = row.lastTestError;
	} else if (row.syncStatus === 'failed') {
		// The account answers but its channel list did not sync.
		status = 'warning';
		lastError = row.lastSyncError;
	} else if (row.lastEpgSyncError !== null) {
		// Channels still play, but the guide is going stale. The guide often comes
		// from its own URL, so say which part failed.
		status = 'warning';
		lastError = row.lastEpgSyncError
			? `EPG sync failed: ${row.lastEpgSyncError}`
			: 'EPG sync failed';
	} else if (row.lastTestSuccess === true || row.syncStatus === 'success') {
		status = 'healthy';
	} else {
		status = 'untested';
	}
	const lastSuccessAt =
		latest(
			row.lastTestSuccess === true ? row.lastTestedAt : null,
			row.syncStatus === 'success' ? row.lastSyncAt : null
		) ?? null;
	return finish('livetv-account', {
		id: row.id,
		name: row.name,
		type: row.providerType,
		enabled: row.enabled !== false,
		lastKnownStatus: status,
		lastCheckedAt: latest(row.lastTestedAt, row.lastSyncAt, row.lastEpgSyncAt),
		lastSuccessAt,
		lastError,
		consecutiveFailures: null
	});
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export async function listIntegrationHealth(now = Date.now()): Promise<IntegrationHealth[]> {
	const [indexerRows, clientRows, mediaRows, notificationRows, nntpRows, subtitleRows, tvRows] =
		await Promise.all([
			db
				.select({
					id: indexers.id,
					name: indexers.name,
					definitionId: indexers.definitionId,
					enabled: indexers.enabled,
					health: indexerStatus.health,
					consecutiveFailures: indexerStatus.consecutiveFailures,
					isDisabled: indexerStatus.isDisabled,
					disabledReason: indexerStatus.disabledReason,
					lastSuccess: indexerStatus.lastSuccess,
					lastFailure: indexerStatus.lastFailure,
					lastErrorMessage: indexerStatus.lastErrorMessage
				})
				.from(indexers)
				.leftJoin(indexerStatus, eq(indexerStatus.indexerId, indexers.id)),
			db
				.select({
					id: downloadClients.id,
					name: downloadClients.name,
					implementation: downloadClients.implementation,
					enabled: downloadClients.enabled,
					health: downloadClients.health,
					consecutiveFailures: downloadClients.consecutiveFailures,
					lastSuccess: downloadClients.lastSuccess,
					lastFailure: downloadClients.lastFailure,
					lastFailureMessage: downloadClients.lastFailureMessage,
					lastCheckedAt: downloadClients.lastCheckedAt
				})
				.from(downloadClients),
			db
				.select({
					id: mediaBrowserServers.id,
					name: mediaBrowserServers.name,
					type: mediaBrowserServers.serverType,
					enabled: mediaBrowserServers.enabled,
					lastTestedAt: mediaBrowserServers.lastTestedAt,
					testResult: mediaBrowserServers.testResult,
					testError: mediaBrowserServers.testError
				})
				.from(mediaBrowserServers),
			db
				.select({
					id: notificationConnections.id,
					name: notificationConnections.name,
					provider: notificationConnections.provider,
					enabled: notificationConnections.enabled,
					consecutiveFailures: notificationConnections.consecutiveFailures,
					lastSuccessAt: notificationConnections.lastSuccessAt,
					lastAttemptAt: notificationConnections.lastAttemptAt,
					lastError: notificationConnections.lastError
				})
				.from(notificationConnections),
			db
				.select({
					id: nntpServers.id,
					name: nntpServers.name,
					enabled: nntpServers.enabled,
					lastTestedAt: nntpServers.lastTestedAt,
					testResult: nntpServers.testResult,
					testError: nntpServers.testError
				})
				.from(nntpServers),
			db
				.select({
					id: subtitleProviders.id,
					name: subtitleProviders.name,
					implementation: subtitleProviders.implementation,
					enabled: subtitleProviders.enabled,
					consecutiveFailures: subtitleProviders.consecutiveFailures,
					lastError: subtitleProviders.lastError,
					lastErrorAt: subtitleProviders.lastErrorAt,
					throttledUntil: subtitleProviders.throttledUntil
				})
				.from(subtitleProviders),
			db
				.select({
					id: livetvAccounts.id,
					name: livetvAccounts.name,
					providerType: livetvAccounts.providerType,
					enabled: livetvAccounts.enabled,
					lastTestedAt: livetvAccounts.lastTestedAt,
					lastTestSuccess: livetvAccounts.lastTestSuccess,
					lastTestError: livetvAccounts.lastTestError,
					lastSyncAt: livetvAccounts.lastSyncAt,
					lastSyncError: livetvAccounts.lastSyncError,
					syncStatus: livetvAccounts.syncStatus,
					lastEpgSyncAt: livetvAccounts.lastEpgSyncAt,
					lastEpgSyncError: livetvAccounts.lastEpgSyncError
				})
				.from(livetvAccounts)
		]);

	return [
		...indexerRows.map(normalizeIndexer),
		...clientRows.map(normalizeDownloadClient),
		...mediaRows.map((row) => normalizeTestedServer('media-server', row)),
		...notificationRows.map(normalizeNotification),
		...nntpRows.map((row) => normalizeTestedServer('usenet-server', { ...row, type: null })),
		...subtitleRows.map((row) => normalizeSubtitleProvider(row, now)),
		...tvRows.map(normalizeLiveTvAccount)
	];
}

// ---------------------------------------------------------------------------
// Testing
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the integration's own connection test. Returns `null` when no
 * integration of that kind has this id.
 */
export async function testIntegration(
	kind: IntegrationKind,
	id: string
): Promise<IntegrationTestResult | null> {
	const startedAt = Date.now();
	const done = (success: boolean, error?: string): IntegrationTestResult => ({
		success,
		...(success || !error ? {} : { error }),
		durationMs: Date.now() - startedAt
	});

	switch (kind) {
		case 'indexer': {
			const { getIndexerManager } = await import('#lib/server/indexers/IndexerManager.js');
			const manager = await getIndexerManager();
			const config = await manager.getIndexer(id);
			if (!config) return null;
			const { id: _id, ...rest } = config;
			try {
				// Passing the id records the outcome on the indexer's status, as the settings page does.
				await manager.testIndexer(rest, id);
				return done(true);
			} catch (error) {
				return done(false, errorMessage(error));
			}
		}
		case 'download-client': {
			const { getDownloadClientManager } =
				await import('#lib/server/downloadClients/DownloadClientManager.js');
			const manager = getDownloadClientManager();
			if (!(await manager.getClient(id))) return null;
			const result = await manager.testClientById(id);
			return done(result.success, result.error);
		}
		case 'media-server': {
			const { getMediaBrowserManager } =
				await import('#lib/server/notifications/mediabrowser/index.js');
			const result = await getMediaBrowserManager().testServer(id);
			if (!result.success && result.error === 'Server not found') return null;
			return done(result.success, result.error);
		}
		case 'notification': {
			const { getNotificationDeliveryService } =
				await import('#lib/server/notifications/core/delivery.js');
			const result = await getNotificationDeliveryService().test(id);
			if (!result.ok && result.error === 'Connection not found') return null;
			return done(result.ok, result.error);
		}
		case 'usenet-server': {
			const { getNntpServerService } =
				await import('#lib/server/streaming/nzb/NntpServerService.js');
			const { testNntpConnection } = await import('#lib/server/streaming/nzb/NntpTestUtils.js');
			const service = getNntpServerService();
			const server = await service.getServerWithPassword(id);
			if (!server) return null;
			const result = await testNntpConnection(
				server.host,
				server.port,
				server.useSsl ?? true,
				server.username,
				server.password,
				{ allowInvalidCerts: server.allowInvalidCerts ?? false }
			);
			await service.updateTestResult(
				server.id,
				result.success ? 'success' : 'failed',
				result.error
			);
			return done(result.success, result.error);
		}
		case 'subtitle-provider': {
			const { getSubtitleProviderManager } =
				await import('#lib/server/subtitles/services/SubtitleProviderManager.js');
			const manager = getSubtitleProviderManager();
			const config = await manager.getProvider(id);
			if (!config) return null;
			const { id: _id, consecutiveFailures: _failures, ...rest } = config;
			try {
				await manager.testProvider(rest);
				return done(true);
			} catch (error) {
				return done(false, errorMessage(error));
			}
		}
		case 'livetv-account': {
			const { getLiveTvAccountManager } =
				await import('#lib/server/livetv/LiveTvAccountManager.js');
			const manager = getLiveTvAccountManager();
			if (!(await manager.getAccount(id))) return null;
			const result = await manager.testAccount(id);
			return done(result.success, result.error);
		}
	}
}
