/** Fetches the file behind a link of a search result, as Prowlarr does for its clients. */

import { getDownloadResolutionService } from '#lib/server/downloads/DownloadResolutionService.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import { redactText } from '#lib/server/utils/urlSecurity.js';
import { createChildLogger } from '#lib/logging/index.js';
import { findExternalIndexer, type ExternalIndexer } from './indexers.js';
import { readDownloadLink, type DownloadLink } from './links.js';
import { errorXml, refusalOf } from './newznab.js';

const logger = createChildLogger({ module: 'ProwlarrCompat', logDomain: 'indexers' });

type Fetched = { data?: Buffer; magnetUrl?: string; error?: string };

async function fetchFile(
	{ config }: ExternalIndexer,
	{ url, details }: DownloadLink,
	title: string
): Promise<Fetched> {
	if (config.protocol === 'usenet') {
		const indexer = await (await getIndexerManager()).getIndexerInstance(config.id);
		const result = await indexer?.downloadTorrent?.(url, { releaseDetailsUrl: details });
		return result?.success ? { data: result.data } : { error: result?.error };
	}
	const result = await getDownloadResolutionService().resolve({
		downloadUrl: url,
		commentsUrl: details,
		indexerId: config.id,
		title
	});
	return result.success
		? { data: result.torrentFile, magnetUrl: result.magnetUrl }
		: { error: result.error };
}

/** A name for the header: plain for old clients, and the real one for the others. */
function contentDisposition(name: string): string {
	const plain = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
	const encoded = encodeURIComponent(name.replace(/[\ud800-\udfff]/g, '')).replace(
		/['()*]/g,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
	);
	return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

export async function handleDownload(arrId: number, params: URLSearchParams): Promise<Response> {
	const indexer = await findExternalIndexer(arrId);
	if (!indexer) return errorXml(404, 404, 'Indexer not found');
	const link = readDownloadLink(indexer, params.get('link') ?? '');
	if (!link) return errorXml(400, 400, 'Invalid download link');
	const title = params.get('file') || 'download';

	// A magnet costs the indexer nothing, so no limit applies to it.
	if (link.url.startsWith('magnet:')) return redirectTo(link.url);
	const refusal = await refusalOf(indexer, 'grabs');
	if (refusal) return refusal;

	const { data, magnetUrl, error } = await fetchFile(indexer, link, title);
	if (magnetUrl?.startsWith('magnet:')) return redirectTo(magnetUrl);
	if (!data) {
		const reason = redactText(error ?? 'The indexer returned no file');
		logger.warn({ indexerId: indexer.config.id, reason }, '[ProwlarrCompat] Download failed');
		return (await refusalOf(indexer, 'grabs')) ?? errorXml(502, 900, reason);
	}
	const [type, extension] =
		indexer.config.protocol === 'usenet'
			? ['application/x-nzb', 'nzb']
			: ['application/x-bittorrent', 'torrent'];
	return new Response(new Uint8Array(data), {
		headers: {
			'Content-Type': type,
			'Content-Length': String(data.length),
			'Content-Disposition': contentDisposition(`${title}.${extension}`),
			'Cache-Control': 'no-store'
		}
	});
}

const redirectTo = (location: string): Response =>
	new Response(null, { status: 302, headers: { Location: location } });
