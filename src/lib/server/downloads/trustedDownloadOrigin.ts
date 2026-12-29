import { createChildLogger } from '#lib/logging/index.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';

const logger = createChildLogger({ module: 'TrustedDownloadOrigin' });

/**
 * The origin of a download link when it is an indexer the operator set up, which
 * may be on the local network. A pushed release can come without an indexer id:
 * its link is then compared with every enabled indexer.
 */
export async function findTrustedDownloadOrigin(
	url: string | null | undefined,
	indexerId: string | null | undefined
): Promise<string | undefined> {
	if (!url) return undefined;

	try {
		const manager = await getIndexerManager();
		if (indexerId) {
			return (await manager.getIndexerInstance(indexerId))?.getTrustedDownloadOrigin?.(url);
		}
		for (const indexer of await manager.getEnabledIndexers()) {
			const origin = indexer.getTrustedDownloadOrigin?.(url);
			if (origin) return origin;
		}
	} catch (error) {
		// The link is then held to the rule for public addresses; most are.
		logger.warn({ err: error, indexerId }, 'Could not look up the indexer of a download link');
	}
	return undefined;
}
