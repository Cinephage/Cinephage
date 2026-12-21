import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

import { toHealthEntries } from './health.js';
import type { IntegrationHealth } from '#lib/server/diagnostics/integration-health.js';

function integration(overrides: Partial<IntegrationHealth>): IntegrationHealth {
	return {
		kind: 'download-client',
		id: 'x',
		name: 'qBittorrent',
		type: 'qbittorrent',
		enabled: true,
		status: 'healthy',
		lastKnownStatus: 'healthy',
		lastCheckedAt: null,
		lastSuccessAt: null,
		lastError: null,
		consecutiveFailures: 0,
		settingsHref: '/settings/integrations/download-clients',
		...overrides
	};
}

describe('toHealthEntries', () => {
	it('lists only failing and warning integrations, with Radarr check names where one exists', () => {
		const entries = toHealthEntries([
			integration({ status: 'healthy' }),
			integration({ status: 'disabled', lastKnownStatus: 'failing', lastError: 'old' }),
			integration({ status: 'untested' }),
			integration({
				kind: 'indexer',
				name: 'TorrentLeech',
				status: 'failing',
				lastError: 'HTTP 503'
			}),
			integration({ kind: 'notification', name: 'Discord', status: 'failing' }),
			integration({
				kind: 'subtitle-provider',
				name: 'Betaseries',
				status: 'warning',
				lastError: 'Rate limited'
			})
		]);

		expect(entries).toEqual([
			{
				id: 1,
				source: 'IndexerStatusCheck',
				type: 'error',
				message: 'Indexer TorrentLeech: HTTP 503',
				wikiUrl: null
			},
			{
				id: 2,
				source: 'NotificationStatusCheck',
				type: 'error',
				message: 'Notification connection Discord is failing',
				wikiUrl: null
			},
			{
				id: 3,
				source: 'SubtitleProviderCheck',
				type: 'warning',
				message: 'Subtitle provider Betaseries: Rate limited',
				wikiUrl: null
			}
		]);
	});

	it('keeps the download client check name and message shape it had before', () => {
		expect(toHealthEntries([integration({ status: 'warning', lastError: null })])).toMatchObject([
			{
				source: 'DownloadClientCheck',
				type: 'warning',
				message: 'Download client qBittorrent has connection issues'
			}
		]);
	});

	it('returns an empty list when nothing is wrong', () => {
		expect(toHealthEntries([integration({})])).toEqual([]);
	});
});
