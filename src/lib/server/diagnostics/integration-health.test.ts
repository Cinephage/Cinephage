import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

import {
	isIntegrationKind,
	normalizeDownloadClient,
	normalizeIndexer,
	normalizeLiveTvAccount,
	normalizeNotification,
	normalizeSubtitleProvider,
	normalizeTestedServer,
	type IndexerRow
} from './integration-health.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const PAST = '2026-12-21T10:00:00.000Z';
const EARLIER = '2026-12-20T10:00:00.000Z';
const FUTURE = '2026-12-21T13:00:00.000Z';

function indexer(overrides: Partial<IndexerRow> = {}): IndexerRow {
	return {
		id: 'i1',
		name: 'Indexer',
		definitionId: 'torrentleech',
		enabled: true,
		health: 'healthy',
		consecutiveFailures: 0,
		isDisabled: false,
		disabledReason: null,
		lastSuccess: PAST,
		lastFailure: null,
		lastErrorMessage: null,
		...overrides
	};
}

describe('normalizeIndexer', () => {
	it('reports a healthy indexer and its settings page', () => {
		const row = normalizeIndexer(indexer());
		expect(row).toMatchObject({
			kind: 'indexer',
			status: 'healthy',
			type: 'torrentleech',
			lastCheckedAt: PAST,
			lastError: null,
			settingsHref: '/settings/integrations/indexers'
		});
	});

	it('treats an indexer with no status row as healthy, not failing', () => {
		const row = normalizeIndexer(
			indexer({ health: null, consecutiveFailures: null, isDisabled: null, lastSuccess: null })
		);
		expect(row.status).toBe('healthy');
		expect(row.consecutiveFailures).toBe(0);
	});

	it('reports an auto-disabled indexer as failing with its last error', () => {
		const row = normalizeIndexer(
			indexer({
				isDisabled: true,
				disabledReason: 'consecutive_failures',
				health: 'disabled',
				consecutiveFailures: 5,
				lastFailure: FUTURE,
				lastErrorMessage: 'HTTP 503'
			})
		);
		expect(row.status).toBe('failing');
		expect(row.lastError).toBe('HTTP 503');
		expect(row.lastCheckedAt).toBe(FUTURE);
	});

	it('reports an exhausted quota as a warning, since it clears by itself', () => {
		const row = normalizeIndexer(indexer({ isDisabled: true, disabledReason: 'quota_exceeded' }));
		expect(row.status).toBe('warning');
	});

	it('shows disabled while keeping what it last saw', () => {
		const row = normalizeIndexer(
			indexer({ enabled: false, health: 'failing', lastErrorMessage: 'timeout' })
		);
		expect(row.status).toBe('disabled');
		expect(row.lastKnownStatus).toBe('failing');
		expect(row.lastError).toBe('timeout');
	});
});

describe('normalizeDownloadClient', () => {
	const base = {
		id: 'd1',
		name: 'qBittorrent',
		implementation: 'qbittorrent',
		enabled: true,
		health: 'healthy',
		consecutiveFailures: 0,
		lastSuccess: null,
		lastFailure: null,
		lastFailureMessage: null,
		lastCheckedAt: null
	};

	it('is untested before any check ran', () => {
		expect(normalizeDownloadClient(base).status).toBe('untested');
	});

	it('maps the stored health and keeps the failure message only when unhealthy', () => {
		const failing = normalizeDownloadClient({
			...base,
			health: 'failing',
			consecutiveFailures: 3,
			lastFailure: PAST,
			lastCheckedAt: PAST,
			lastFailureMessage: 'Connection refused'
		});
		expect(failing).toMatchObject({ status: 'failing', lastError: 'Connection refused' });

		const healthy = normalizeDownloadClient({
			...base,
			lastSuccess: PAST,
			lastCheckedAt: PAST,
			lastFailureMessage: 'old error'
		});
		expect(healthy).toMatchObject({ status: 'healthy', lastError: null, lastSuccessAt: PAST });
	});
});

describe('normalizeTestedServer', () => {
	const base = {
		id: 's1',
		name: 'Jellyfin',
		type: 'jellyfin',
		enabled: true,
		lastTestedAt: PAST,
		testResult: 'success',
		testError: null
	};

	it('maps the last test outcome', () => {
		expect(normalizeTestedServer('media-server', base)).toMatchObject({
			status: 'healthy',
			lastSuccessAt: PAST,
			settingsHref: '/settings/integrations/media-browsers'
		});
		expect(
			normalizeTestedServer('usenet-server', {
				...base,
				testResult: 'failed',
				testError: '502 Bad auth'
			})
		).toMatchObject({
			status: 'failing',
			lastSuccessAt: null,
			lastError: '502 Bad auth',
			settingsHref: '/settings/integrations/nntp-servers'
		});
		expect(
			normalizeTestedServer('media-server', { ...base, testResult: null, lastTestedAt: null })
				.status
		).toBe('untested');
	});
});

describe('normalizeNotification', () => {
	const base = {
		id: 'n1',
		name: 'Discord',
		provider: 'discord',
		enabled: true,
		consecutiveFailures: 0,
		lastSuccessAt: PAST,
		lastAttemptAt: PAST,
		lastError: null
	};

	it('is untested before the first delivery', () => {
		expect(
			normalizeNotification({ ...base, lastSuccessAt: null, lastAttemptAt: null }).status
		).toBe('untested');
	});

	it('is failing after failed deliveries, until one succeeds', () => {
		const failing = { ...base, consecutiveFailures: 2, lastSuccessAt: EARLIER, lastError: '401' };
		expect(normalizeNotification(failing)).toMatchObject({
			status: 'failing',
			lastError: '401',
			consecutiveFailures: 2
		});
	});

	it('is healthy with no failures', () => {
		expect(normalizeNotification(base)).toMatchObject({ status: 'healthy', lastError: null });
	});
});

describe('normalizeSubtitleProvider', () => {
	const base = {
		id: 'p1',
		name: 'OpenSubtitles',
		implementation: 'opensubtitles',
		enabled: true,
		consecutiveFailures: 0,
		lastError: null,
		lastErrorAt: null,
		throttledUntil: null
	};

	it('is healthy with no recorded failures', () => {
		expect(normalizeSubtitleProvider(base, NOW)).toMatchObject({
			status: 'healthy',
			lastSuccessAt: null
		});
	});

	it('is a warning when throttled with no failure, and failing after failures', () => {
		expect(
			normalizeSubtitleProvider(
				{ ...base, throttledUntil: FUTURE, lastError: '429', lastErrorAt: PAST },
				NOW
			)
		).toMatchObject({ status: 'warning', lastError: '429' });
		// The backoff after failures is not a reason to downgrade them to a warning.
		expect(
			normalizeSubtitleProvider(
				{
					...base,
					consecutiveFailures: 110,
					throttledUntil: FUTURE,
					lastError: 'Invalid API token',
					lastErrorAt: PAST
				},
				NOW
			).status
		).toBe('failing');
		expect(
			normalizeSubtitleProvider(
				{ ...base, consecutiveFailures: 4, lastError: 'Invalid key', lastErrorAt: PAST },
				NOW
			)
		).toMatchObject({ status: 'failing', lastError: 'Invalid key', lastCheckedAt: PAST });
	});
});

describe('normalizeLiveTvAccount', () => {
	const base = {
		id: 'l1',
		name: 'IPTV',
		providerType: 'xstream',
		enabled: true,
		lastTestedAt: null,
		lastTestSuccess: null,
		lastTestError: null,
		lastSyncAt: null,
		lastSyncError: null,
		syncStatus: 'never',
		lastEpgSyncAt: null,
		lastEpgSyncError: null
	};

	it('is untested with no test and no sync', () => {
		expect(normalizeLiveTvAccount(base).status).toBe('untested');
	});

	it('puts a failed test above a failed sync', () => {
		expect(
			normalizeLiveTvAccount({
				...base,
				lastTestedAt: PAST,
				lastTestSuccess: false,
				lastTestError: 'Account expired',
				syncStatus: 'failed',
				lastSyncError: 'HTTP 500'
			})
		).toMatchObject({ status: 'failing', lastError: 'Account expired' });
	});

	it('reports a failed sync on a reachable account as a warning', () => {
		expect(
			normalizeLiveTvAccount({
				...base,
				lastTestedAt: EARLIER,
				lastTestSuccess: true,
				lastSyncAt: PAST,
				syncStatus: 'failed',
				lastSyncError: 'HTTP 500'
			})
		).toMatchObject({
			status: 'warning',
			lastError: 'HTTP 500',
			lastCheckedAt: PAST,
			lastSuccessAt: EARLIER,
			settingsHref: '/settings/integrations/livetv?tab=accounts'
		});
	});

	it('reports a failed EPG sync on an otherwise healthy account as a warning', () => {
		expect(
			normalizeLiveTvAccount({
				...base,
				lastTestedAt: EARLIER,
				lastTestSuccess: true,
				lastSyncAt: EARLIER,
				syncStatus: 'success',
				lastEpgSyncAt: PAST,
				lastEpgSyncError: 'HTTP 503'
			})
		).toMatchObject({
			status: 'warning',
			lastError: 'EPG sync failed: HTTP 503',
			lastCheckedAt: PAST,
			lastSuccessAt: EARLIER
		});
	});

	it('puts a failed test and a failed channel sync above a failed EPG sync', () => {
		const epgFailed = { ...base, lastEpgSyncAt: PAST, lastEpgSyncError: 'HTTP 503' };
		expect(
			normalizeLiveTvAccount({
				...epgFailed,
				lastTestSuccess: false,
				lastTestError: 'Account expired'
			})
		).toMatchObject({ status: 'failing', lastError: 'Account expired' });
		expect(
			normalizeLiveTvAccount({ ...epgFailed, syncStatus: 'failed', lastSyncError: 'HTTP 500' })
		).toMatchObject({ status: 'warning', lastError: 'HTTP 500' });
	});

	it('is healthy again once the EPG sync succeeds', () => {
		expect(
			normalizeLiveTvAccount({ ...base, lastTestSuccess: true, lastEpgSyncAt: PAST })
		).toMatchObject({ status: 'healthy', lastError: null });
	});

	it('is healthy after a successful sync even without a test', () => {
		expect(
			normalizeLiveTvAccount({ ...base, lastSyncAt: PAST, syncStatus: 'success' })
		).toMatchObject({ status: 'healthy', lastSuccessAt: PAST });
	});
});

describe('isIntegrationKind', () => {
	it('accepts known kinds only', () => {
		expect(isIntegrationKind('download-client')).toBe(true);
		expect(isIntegrationKind('livetv-account')).toBe(true);
		expect(isIntegrationKind('plex')).toBe(false);
	});
});
