/**
 * Download links a Prowlarr client gets.
 *
 * As with Prowlarr they lead back here, so that the file is fetched with the
 * login of the indexer and no passkey is shown. The real link travels inside,
 * encrypted and tied to its indexer: a client can neither read it nor have
 * another address fetched in its place.
 */

import { withBase } from '#lib/paths.js';
import { decryptCredential, encryptCredential } from '#lib/server/crypto/credentialsCrypto.js';
import type { ExternalIndexer } from './indexers.js';

const PURPOSE = 'prowlarr-download-link';

export interface DownloadLink {
	url: string;
	/** Page of the release, which some indexers need to find the file. */
	details?: string;
}

/**
 * The address the client reached this server under. The External URL will not do:
 * it can lead through a sign-in page that a download client cannot pass.
 */
export function serverOrigin(event: { request: Request; url: URL }): string {
	const first = (name: string) => event.request.headers.get(name)?.split(',')[0].trim();
	const host = first('x-forwarded-host') || first('host') || event.url.host;
	const proto = (first('x-forwarded-proto') || event.url.protocol).replace(/:$/, '');
	return `${proto === 'https' ? 'https' : 'http'}://${host}`;
}

export function createDownloadLink(
	origin: string,
	apiKey: string | null,
	indexer: ExternalIndexer,
	title: string,
	link: DownloadLink
): string {
	const url = new URL(withBase(`/api/prowlarr/${indexer.arrId}/download`), origin);
	// A download client sends no header, so the key has to be in the link.
	if (apiKey) url.searchParams.set('apikey', apiKey);
	url.searchParams.set('link', encryptCredential(PURPOSE, indexer.config.id, JSON.stringify(link)));
	url.searchParams.set('file', title);
	return url.href;
}

export function readDownloadLink(indexer: ExternalIndexer, value: string): DownloadLink | null {
	const text = decryptCredential(PURPOSE, indexer.config.id, value, 'Prowlarr download link');
	return text === null ? null : (JSON.parse(text) as DownloadLink);
}
