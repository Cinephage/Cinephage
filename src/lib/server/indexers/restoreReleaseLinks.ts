import { getIndexerManager } from './IndexerManager.js';

interface RedactableRelease {
	indexerId?: string | null;
	indexerName?: string | null;
	downloadUrl?: string | null;
	commentsUrl?: string | null;
}

const isRedacted = (url: string | null | undefined): boolean =>
	!!url && (url.includes('[REDACTED]') || url.includes('%5BREDACTED%5D'));

/**
 * A release chosen from a search response comes back with its key redacted. Put
 * the key back before anything downloads or stores the link: not every consumer
 * goes through the indexer (client fallback, retry). The indexer is found by
 * name when the caller has no id, as with the Radarr/Sonarr compatible API.
 */
export async function restoreReleaseLinks<T extends RedactableRelease>(release: T): Promise<T> {
	if (!isRedacted(release.downloadUrl) && !isRedacted(release.commentsUrl)) return release;

	const manager = await getIndexerManager();
	const id =
		release.indexerId ??
		(await manager.getIndexers()).find((config) => config.name === release.indexerName)?.id;
	const indexer = id ? await manager.getIndexerInstance(id) : undefined;
	if (!indexer || !('reconstructDownloadUrl' in indexer)) return release;

	const restore = indexer.reconstructDownloadUrl as (url: string) => string;
	const restored = { ...release };
	for (const field of ['downloadUrl', 'commentsUrl'] as const) {
		const url = release[field];
		if (url && isRedacted(url)) restored[field] = restore.call(indexer, url);
	}
	return restored;
}
