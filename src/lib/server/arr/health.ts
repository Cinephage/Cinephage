/**
 * Radarr/Sonarr-compatible `health` response, built from the integration health
 * Cinephage already tracks (see `diagnostics/integration-health.ts`): one entry
 * per enabled integration that is failing (`error`) or degraded (`warning`).
 * Healthy, disabled and never-tested integrations are left out, as Radarr only
 * lists problems.
 *
 * Indexer, download client and notification entries use Radarr's own check
 * names, so clients that group or filter by `source` recognise them; the other
 * integrations have no Radarr equivalent and get a Cinephage-specific name.
 *
 * Field set confirmed against HealthResource in Radarr/Sonarr's actual
 * openapi.json.
 */

import {
	listIntegrationHealth,
	type IntegrationHealth,
	type IntegrationKind
} from '#lib/server/diagnostics/integration-health.js';

const SOURCE: Record<IntegrationKind, string> = {
	indexer: 'IndexerStatusCheck',
	'download-client': 'DownloadClientCheck',
	notification: 'NotificationStatusCheck',
	'media-server': 'MediaServerCheck',
	'usenet-server': 'UsenetServerCheck',
	'subtitle-provider': 'SubtitleProviderCheck',
	'livetv-account': 'LiveTvAccountCheck'
};

const NOUN: Record<IntegrationKind, string> = {
	indexer: 'Indexer',
	'download-client': 'Download client',
	notification: 'Notification connection',
	'media-server': 'Media server',
	'usenet-server': 'Usenet server',
	'subtitle-provider': 'Subtitle provider',
	'livetv-account': 'Live TV account'
};

export function toHealthEntries(integrations: IntegrationHealth[]): Record<string, unknown>[] {
	const issues: Record<string, unknown>[] = [];
	let nextId = 1;

	for (const integration of integrations) {
		if (integration.status !== 'failing' && integration.status !== 'warning') continue;
		const what = `${NOUN[integration.kind]} ${integration.name}`;
		const fallback =
			integration.status === 'failing' ? `${what} is failing` : `${what} has connection issues`;
		issues.push({
			id: nextId++,
			source: SOURCE[integration.kind],
			type: integration.status === 'failing' ? 'error' : 'warning',
			message: integration.lastError ? `${what}: ${integration.lastError}` : fallback,
			wikiUrl: null
		});
	}

	return issues;
}

export async function buildHealth(): Promise<Record<string, unknown>[]> {
	return toHealthEntries(await listIntegrationHealth());
}
