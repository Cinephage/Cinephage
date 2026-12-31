/**
 * DownloadResolutionService
 *
 * Resolves release download URLs to actual torrent data or magnet links.
 * Following the Radarr/Prowlarr pattern, this service fetches torrent files
 * server-side through the indexer (with proper auth/cookies).
 *
 * CRITICAL: We always prefer torrent files over magnet links, especially for
 * private trackers like nCore. Torrent files contain the private tracker
 * announce URL which is required for the torrent to work. Magnet links built
 * from info hashes only contain public trackers, which breaks private trackers.
 */

import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import {
	parseTorrentFile,
	extractInfoHashFromMagnet,
	buildMagnetFromInfoHash
} from '#lib/server/downloadClients/utils/torrentParser.js';
import { createChildLogger } from '#lib/logging/index.js';
import { redactUrl } from '#lib/server/utils/urlSecurity.js';
import { INDEXER_USER_AGENT } from '#lib/server/indexers/http/userAgent.js';
import { getIndexerFeatures } from '#lib/server/indexers/features.js';
import { fetchWithTimeout } from '#lib/server/http/ssrf-protection.js';

const logger = createChildLogger({ module: 'DownloadResolutionService' });

/**
 * Input for resolving a download.
 */
export interface ResolveDownloadInput {
	/** Download URL (torrent file URL) */
	downloadUrl?: string | null;
	/** Magnet URL if already known */
	magnetUrl?: string | null;
	/** Info hash if already known */
	infoHash?: string | null;
	/** Indexer ID that provided the release */
	indexerId?: string | null;
	/** Release title (for building magnet links) */
	title: string;
	/** URL to the release details/comments page (needed by some indexers for download resolution) */
	commentsUrl?: string | null;
}

/**
 * Result of resolving a download.
 */
export interface ResolvedDownload {
	/** Whether resolution was successful */
	success: boolean;
	/** Magnet URL to use (only for public trackers without torrent file) */
	magnetUrl?: string;
	/** Torrent file data (preferred - contains private tracker announce URLs) */
	torrentFile?: Buffer;
	/** Info hash (always extracted if possible) */
	infoHash?: string;
	/** Error message if resolution failed */
	error?: string;
	/** Whether we fell back to original URL */
	usedFallback?: boolean;
}

/**
 * Service for resolving download URLs to actual download data.
 */
class DownloadResolutionService {
	/**
	 * Resolve a release to downloadable data (torrent file or magnet link).
	 *
	 * Resolution priority (torrent files are ALWAYS preferred):
	 * 1. Fetch torrent file through indexer (preferred - contains private tracker info)
	 * 2. Use existing magnet URL (for public trackers without direct torrent)
	 * 3. Build magnet from info hash (fallback for public trackers)
	 *
	 * CRITICAL: We never build magnet links from fetched torrent files, as this
	 * would lose private tracker announce URLs and break private trackers.
	 *
	 * @param input - Release download info
	 * @returns Resolved download with torrent file or magnet URL
	 */
	/**
	 * Resolved torrents, keyed by indexer + download URL.
	 *
	 * One search pass resolves the same pack once per missing episode - five
	 * episodes across three pack variants meant 30-75 tracker requests, several
	 * of them to `dl.php`, which is exactly the burst that gets rate limited.
	 * The bytes for a topic do not change inside a pass, so reuse them.
	 */
	private readonly resolvedCache = new Map<string, { at: number; value: ResolvedDownload }>();
	private static readonly RESOLVED_TTL_MS = 60_000;
	private static readonly RESOLVED_CACHE_MAX = 200;

	/**
	 * A URL carrying a one-time token must not be replayed even within the TTL:
	 * nCore's `&key=` is single-use, and serving a cached body for a second grab
	 * would hand the client a torrent it can no longer announce to.
	 */
	private static isCacheableUrl(url: string | null | undefined): url is string {
		if (!url) return false;
		return !/[?&](key|token|auth|passkey|apikey)=/i.test(url);
	}

	async resolve(input: ResolveDownloadInput): Promise<ResolvedDownload> {
		const key = DownloadResolutionService.isCacheableUrl(input.downloadUrl)
			? `${input.indexerId ?? ''}|${input.downloadUrl}`
			: null;

		if (key) {
			const hit = this.resolvedCache.get(key);
			if (hit && Date.now() - hit.at < DownloadResolutionService.RESOLVED_TTL_MS) {
				logger.debug({ title: input.title }, 'Reusing a torrent resolved moments ago');
				return hit.value;
			}
		}

		const value = await this.resolveUncached(input);

		if (key && value.success) {
			if (this.resolvedCache.size >= DownloadResolutionService.RESOLVED_CACHE_MAX) {
				// Oldest first: a Map keeps insertion order.
				const oldest = this.resolvedCache.keys().next();
				if (!oldest.done) this.resolvedCache.delete(oldest.value);
			}
			this.resolvedCache.set(key, { at: Date.now(), value });
		}

		return value;
	}

	private async resolveUncached(input: ResolveDownloadInput): Promise<ResolvedDownload> {
		const { downloadUrl, magnetUrl, infoHash, indexerId, title, commentsUrl } = input;

		logger.debug(
			{
				title,
				hasMagnetUrl: !!magnetUrl,
				hasDownloadUrl: !!downloadUrl,
				hasInfoHash: !!infoHash,
				indexerId
			},
			'Resolving download'
		);

		// Strategy 0: Public trackers - the API-provided infohash/magnet is the canonical
		// download method. Their torrent-file endpoints are frequently bot-protected (e.g. YTS
		// behind Cloudflare) and offer no benefit over a magnet for a public swarm: there is no
		// private announce URL to preserve. Private/semi-private trackers skip this and fetch the
		// actual .torrent below so their announce URL is kept intact.
		if (indexerId && (magnetUrl || infoHash) && (await this.isPublicIndexer(indexerId))) {
			if (magnetUrl) {
				const extractedHash = (await extractInfoHashFromMagnet(magnetUrl)) || infoHash || undefined;
				logger.debug({ title, infoHash: extractedHash }, 'Public tracker: using magnet URL');
				return { success: true, magnetUrl, infoHash: extractedHash };
			}
			if (infoHash) {
				const builtMagnet = buildMagnetFromInfoHash(infoHash, title);
				logger.debug({ title, infoHash }, 'Public tracker: built magnet from infoHash');
				return { success: true, magnetUrl: builtMagnet, infoHash };
			}
		}

		// Strategy 1: Fetch torrent file through indexer (preferred)
		// This is the primary method - it gets the actual .torrent file which
		// contains the private tracker announce URL needed for private trackers
		if (downloadUrl && indexerId) {
			return this.fetchThroughIndexer(downloadUrl, indexerId, title, commentsUrl ?? undefined);
		}

		// Strategy 2: Use existing magnet URL
		// Only used when we don't have an indexer (e.g., public torrents)
		if (magnetUrl) {
			const extractedHash = (await extractInfoHashFromMagnet(magnetUrl)) || infoHash || undefined;
			logger.debug({ infoHash: extractedHash }, 'Using provided magnet URL');
			return {
				success: true,
				magnetUrl,
				infoHash: extractedHash
			};
		}

		// Strategy 3: Build magnet from info hash
		// Fallback for cases where we only have an info hash (rare)
		if (infoHash) {
			const builtMagnet = buildMagnetFromInfoHash(infoHash, title);
			logger.debug({ infoHash }, 'Built magnet from infoHash');
			return {
				success: true,
				magnetUrl: builtMagnet,
				infoHash
			};
		}

		// Strategy 4: Fallback - return the URL as-is and let download client handle it
		if (downloadUrl) {
			logger.warn(
				{
					title,
					downloadUrl: redactUrl(downloadUrl)
				},
				'No indexer available, using downloadUrl as fallback'
			);

			// Check if downloadUrl is already a magnet
			if (downloadUrl.startsWith('magnet:')) {
				const extractedHash = await extractInfoHashFromMagnet(downloadUrl);
				return {
					success: true,
					magnetUrl: downloadUrl,
					infoHash: extractedHash,
					usedFallback: true
				};
			}

			// Return as downloadUrl (download client will try to fetch it)
			return {
				success: true,
				magnetUrl: downloadUrl, // Not actually a magnet, but we pass it through
				usedFallback: true
			};
		}

		return {
			success: false,
			error: 'No download URL, magnet URL, or info hash provided'
		};
	}

	/**
	 * Determine whether an indexer is a public tracker. For public trackers the API-provided
	 * magnet/infohash is the canonical download method - there is no private announce URL to
	 * preserve, so we avoid their (often bot-protected) torrent-file endpoints.
	 */
	private async isPublicIndexer(indexerId: string): Promise<boolean> {
		try {
			const indexerManager = await getIndexerManager();
			const indexer = await indexerManager.getIndexerInstance(indexerId);
			return indexer?.accessType === 'public';
		} catch (error) {
			logger.debug({ err: error, indexerId }, 'Failed to resolve indexer access type');
			return false;
		}
	}

	/**
	 * Fetch a torrent file through the indexer with proper authentication.
	 */
	private async fetchThroughIndexer(
		downloadUrl: string,
		indexerId: string,
		title: string,
		commentsUrl?: string
	): Promise<ResolvedDownload> {
		// The definition says whether this tracker's download links are forum
		// endpoints; the host does not (a proxied indexer, a mirror or a renamed
		// instance all answer differently from the same tracker).
		const features = await getIndexerFeatures(indexerId);
		const normalizedCommentsUrl = features.forumDownloadLinks
			? this.normalizeForumDownloadUrl(commentsUrl)
			: commentsUrl;
		const normalizedDownloadUrl =
			(features.forumDownloadLinks ? this.normalizeForumDownloadUrl(downloadUrl) : undefined) ??
			downloadUrl;
		const fallbackDetailsUrl =
			(features.forumDownloadLinks
				? (normalizedCommentsUrl ?? this.deriveForumDetailsUrl(normalizedDownloadUrl))
				: normalizedCommentsUrl) ?? undefined;

		logger.debug(
			{
				indexerId,
				url: redactUrl(normalizedDownloadUrl),
				detailsUrl: fallbackDetailsUrl ? redactUrl(fallbackDetailsUrl) : undefined
			},
			'Fetching torrent through indexer'
		);

		try {
			const indexerManager = await getIndexerManager();
			const indexer = await indexerManager.getIndexerInstance(indexerId);

			if (!indexer) {
				logger.warn({ indexerId }, 'Indexer not found, falling back to direct download');
				return this.fetchDirectly(normalizedDownloadUrl, title);
			}

			// Check if indexer supports downloadTorrent method
			if (!indexer.downloadTorrent) {
				logger.warn(
					{
						indexerId
					},
					'Indexer does not support downloadTorrent, falling back to direct download'
				);
				return this.fetchDirectly(normalizedDownloadUrl, title);
			}
			const downloadTorrent = indexer.downloadTorrent.bind(indexer);

			const mapIndexerResult = (result: {
				success: boolean;
				magnetUrl?: string;
				infoHash?: string;
				data?: Buffer;
				error?: string;
			}): ResolvedDownload => {
				// If we got a magnet URL back (redirect)
				if (result.magnetUrl) {
					logger.debug({ infoHash: result.infoHash }, 'Indexer returned magnet URL');
					return {
						success: true,
						magnetUrl: result.magnetUrl,
						infoHash: result.infoHash
					};
				}

				// If we got torrent file data - ALWAYS use it directly
				// NEVER build a magnet link from the torrent file, as this would lose
				// private tracker announce URLs and break private trackers like nCore.
				if (result.data) {
					logger.debug(
						{
							infoHash: result.infoHash,
							dataSize: result.data.length
						},
						'Returning torrent file'
					);
					return {
						success: true,
						torrentFile: result.data,
						infoHash: result.infoHash
					};
				}

				return {
					success: false,
					error: result.error || 'Indexer returned empty result'
				};
			};

			let dailyLimitReached = false;
			const tryIndexer = async (
				url: string,
				releaseDetailsUrl: string | undefined,
				label: 'primary' | 'details-first' | 'details-retry'
			): Promise<ResolvedDownload> => {
				const result = await downloadTorrent(url, {
					releaseDetailsUrl
				});
				if (result.success) {
					return mapIndexerResult(result);
				}
				logger.debug(
					{
						indexerId,
						label,
						url: redactUrl(url),
						error: result.error
					},
					'Indexer download attempt failed'
				);
				if (result.dailyLimitReached) dailyLimitReached = true;
				return {
					success: false,
					error: result.error || 'Indexer download failed'
				};
			};

			// Forum download endpoints are often transient, so derive the details
			// page from the link and try that first.
			const preferDetailsFirst =
				features.forumDownloadLinks &&
				!!fallbackDetailsUrl &&
				fallbackDetailsUrl !== normalizedDownloadUrl;
			if (preferDetailsFirst) {
				const detailsFirstResult = await tryIndexer(
					fallbackDetailsUrl,
					fallbackDetailsUrl,
					'details-first'
				);
				if (detailsFirstResult.success) {
					return detailsFirstResult;
				}
			}

			const primaryResult = await tryIndexer(normalizedDownloadUrl, fallbackDetailsUrl, 'primary');
			if (primaryResult.success) {
				return primaryResult;
			}

			if (
				fallbackDetailsUrl &&
				fallbackDetailsUrl !== normalizedDownloadUrl &&
				!preferDetailsFirst
			) {
				logger.debug(
					{
						indexerId,
						downloadUrl: redactUrl(normalizedDownloadUrl),
						commentsUrl: redactUrl(fallbackDetailsUrl),
						error: primaryResult.error
					},
					'Primary indexer download failed, retrying from details URL'
				);
				const detailsRetryResult = await tryIndexer(
					fallbackDetailsUrl,
					fallbackDetailsUrl,
					'details-retry'
				);
				if (detailsRetryResult.success) {
					return detailsRetryResult;
				}
			}

			// Fetching the same file past the indexer would break the limit as well.
			if (dailyLimitReached) return primaryResult;

			logger.warn(
				{
					indexerId,
					error: primaryResult.error
				},
				'Indexer download failed, trying direct fetch'
			);
			return this.fetchDirectly(normalizedDownloadUrl, title);
		} catch (error) {
			logger.error({ err: error, indexerId }, 'Failed to fetch through indexer');

			// Try direct fetch as fallback
			return this.fetchDirectly(normalizedDownloadUrl, title);
		}
	}

	/**
	 * Derive a stable details URL from an ephemeral forum download link
	 * (`/forum/dl.php?t=<id>`). Only called for definitions that declare
	 * `forumDownloadLinks`, so the path shape is the definition's promise.
	 */
	private deriveForumDetailsUrl(downloadUrl: string): string | undefined {
		try {
			const parsed = new URL(downloadUrl);
			const topicId = parsed.searchParams.get('t');
			const isDlEndpoint = /(?:\/forum)?\/dl\.php$/i.test(parsed.pathname);

			if (isDlEndpoint && topicId) {
				const details = new URL(parsed.toString());
				details.pathname = '/forum/viewtopic.php';
				details.search = '';
				details.searchParams.set('t', topicId);
				return details.toString();
			}
		} catch {
			// Best-effort only.
		}

		return undefined;
	}

	/**
	 * Forum endpoints live under `/forum`, but the page and the download link are
	 * served from both `/viewtopic.php` and `/forum/viewtopic.php` (and the same
	 * for `dl.php`). Only called for definitions that declare `forumDownloadLinks`.
	 */
	private normalizeForumDownloadUrl(url: string | undefined): string | undefined {
		if (!url) {
			return undefined;
		}

		try {
			const parsed = new URL(url);

			if (/^\/viewtopic\.php$/i.test(parsed.pathname)) {
				parsed.pathname = '/forum/viewtopic.php';
				return parsed.toString();
			}

			if (/^\/dl\.php$/i.test(parsed.pathname)) {
				parsed.pathname = '/forum/dl.php';
				return parsed.toString();
			}
		} catch {
			// Best-effort only.
		}

		return url;
	}

	/**
	 * Fetch a torrent file directly (without indexer authentication).
	 * Used as a fallback when indexer is unavailable.
	 */
	private async fetchDirectly(downloadUrl: string, _title: string): Promise<ResolvedDownload> {
		logger.debug({ url: redactUrl(downloadUrl) }, 'Fetching torrent directly');

		// Check if it's already a magnet
		if (downloadUrl.startsWith('magnet:')) {
			const infoHash = await extractInfoHashFromMagnet(downloadUrl);
			return {
				success: true,
				magnetUrl: downloadUrl,
				infoHash,
				usedFallback: true
			};
		}

		try {
			const maxRedirects = 5;
			let currentUrl = downloadUrl;

			for (let i = 0; i < maxRedirects; i++) {
				// Tracker-supplied URL: validate and pin every hop.
				const response = await fetchWithTimeout(currentUrl, {
					method: 'GET',
					headers: {
						Accept: 'application/x-bittorrent, */*',
						// A UA that says "Cinephage/1.0" is a bot signature, and trackers
						// gate on it: RuTracker answers dl.php with a page instead of the
						// .torrent. Use the same browser UA the indexer HTTP path sends.
						'User-Agent': INDEXER_USER_AGENT
					},
					redirect: 'manual'
				});

				// Handle redirects
				if (
					response.status === 301 ||
					response.status === 302 ||
					response.status === 303 ||
					response.status === 307 ||
					response.status === 308
				) {
					const location = response.headers.get('location');
					if (!location) {
						return { success: false, error: 'Redirect without location', usedFallback: true };
					}

					if (location.startsWith('magnet:')) {
						const infoHash = await extractInfoHashFromMagnet(location);
						return {
							success: true,
							magnetUrl: location,
							infoHash,
							usedFallback: true
						};
					}

					currentUrl = new URL(location, currentUrl).toString();
					continue;
				}

				if (!response.ok) {
					return {
						success: false,
						error: `HTTP ${response.status}: ${response.statusText}`,
						usedFallback: true
					};
				}

				const data = Buffer.from(await response.arrayBuffer());
				const parseResult = await parseTorrentFile(data);

				if (!parseResult.success) {
					return {
						success: false,
						error: parseResult.error || 'Failed to parse torrent',
						usedFallback: true
					};
				}

				// Always return the torrent file data directly
				// Never build a magnet link from the torrent file, as this would lose
				// private tracker announce URLs and break private trackers.
				return {
					success: true,
					torrentFile: data,
					infoHash: parseResult.infoHash,
					usedFallback: true
				};
			}

			return { success: false, error: 'Too many redirects', usedFallback: true };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.error({ err: error }, 'Direct fetch failed');
			return { success: false, error: message, usedFallback: true };
		}
	}
}

// Singleton instance
let serviceInstance: DownloadResolutionService | null = null;

/**
 * Get the DownloadResolutionService singleton.
 */
export function getDownloadResolutionService(): DownloadResolutionService {
	if (!serviceInstance) {
		serviceInstance = new DownloadResolutionService();
	}
	return serviceInstance;
}

/**
 * Reset the singleton (for testing).
 */
export function resetDownloadResolutionService(): void {
	serviceInstance = null;
}
