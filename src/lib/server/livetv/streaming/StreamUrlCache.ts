/**
 * Stream URL Cache
 *
 * Manages cached stream URL resolutions with expiration tracking for Live TV streaming.
 * Only caches URL metadata (URL, type, headers) - does NOT open HTTP connections.
 * The actual stream fetch happens at the point of use in the route handler.
 *
 * Based on Stalkerhek pattern:
 * - HLS streams: 30 second URL cache (playlist URLs are reusable)
 * - Direct streams: 5 second URL cache (tokens expire quickly)
 * - Thread-safe with per-lineup locking to prevent concurrent resolutions
 */

import { getLiveTvStreamService } from './LiveTvStreamService.js';
import type { StreamUrlResolution } from './LiveTvStreamService.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { LiveTvProviderType } from '#lib/types/livetv.js';
import { streamHost } from './stream-host.js';

const logger = createChildLogger({ logDomain: 'livetv' as const });

// Expiration timeouts (in milliseconds) - matching Stalkerhek behavior
// Stalker portals enforce ~30s session limits per play_token, so we use 20s
// to ensure we refresh the URL before the token expires
const HLS_STREAM_TIMEOUT_MS = 20_000; // 20 seconds for HLS streams
const DIRECT_STREAM_TIMEOUT_MS = 5_000; // 5 seconds for direct streams

/**
 * Cached stream entry with metadata
 */
interface CachedStream {
	url: string;
	type: 'hls' | 'direct' | 'unknown';
	providerHeaders: Record<string, string>;
	accountId: string;
	channelId: string;
	providerType: string;
	createdAt: number;
	lineupItemId: string;
	format?: 'ts' | 'hls';
	allowPrivateLan: boolean;
}

/**
 * Stream URL Cache
 *
 * Singleton service that manages stream URL lifecycle:
 * 1. Caches resolved stream URLs with timestamps (no HTTP connections opened)
 * 2. Validates URLs before use (checks expiration)
 * 3. Refreshes expired URLs automatically
 * 4. Thread-safe per-lineup locking
 */
class StreamUrlCache {
	private cache: Map<string, CachedStream> = new Map();
	private locks: Map<string, Promise<void>> = new Map();
	/**
	 * Upstreams each lineup item legitimately streams from, keyed by URL host
	 * plus any non-default port.
	 *
	 * The segment proxy takes the upstream URL as a query parameter, so without
	 * binding, anyone holding a streaming key could use it as a general-purpose
	 * outbound proxy. A lineup's own upstream is learned on every resolution,
	 * and HLS playlists add the hosts their segment URLs point at (CDNs
	 * routinely differ from the playlist host). Ports are part of the key so a
	 * provider host cannot be re-used to reach a different service on it.
	 */
	private allowedHosts: Map<string, Set<string>> = new Map();
	/**
	 * Lineup items whose account may stream from the local network. Kept apart
	 * from the cached URL, which is dropped as soon as its token is used while
	 * the segments are still to come.
	 */
	private privateLanLineups: Set<string> = new Set();

	/** Record that `hostname` serves content for this lineup item. */
	allowHost(lineupItemId: string, hostname: string): void {
		const normalized = hostname.toLowerCase();
		let hosts = this.allowedHosts.get(lineupItemId);
		if (!hosts) {
			hosts = new Set();
			this.allowedHosts.set(lineupItemId, hosts);
		}
		hosts.add(normalized);
	}

	/** True when the lineup item has never resolved, so no host is known yet. */
	hasAllowedHosts(lineupItemId: string): boolean {
		return (this.allowedHosts.get(lineupItemId)?.size ?? 0) > 0;
	}

	/** True when `hostname` is known to serve this lineup item's content. */
	isHostAllowed(lineupItemId: string, hostname: string): boolean {
		return this.allowedHosts.get(lineupItemId)?.has(hostname.toLowerCase()) ?? false;
	}

	/** True when the account behind the last resolution may stream from the local network. */
	allowsPrivateLan(lineupItemId: string): boolean {
		return this.privateLanLineups.has(lineupItemId);
	}

	/**
	 * Learn every host a provider playlist references (variants, segments,
	 * key/map URIs). The segment proxy rejects hosts the lineup has never
	 * been told about, and a master playlist's variants routinely live on a
	 * different CDN host than the playlist itself. Relative entries are on the
	 * host that served the playlist, which a redirect may have chosen.
	 */
	allowHostsFromPlaylist(lineupItemId: string, playlist: string, playlistUrl: string): void {
		this.allowHost(lineupItemId, new URL(playlistUrl).host);
		for (const match of playlist.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
			try {
				this.allowHost(lineupItemId, new URL(match[0]).host.toLowerCase());
			} catch {
				// Malformed URL - the rewriter ignores it too.
			}
		}
	}

	/**
	 * Get or create a cached stream resolution for a lineup item.
	 * Returns URL metadata only - caller is responsible for HTTP fetch.
	 *
	 * @param lineupItemId - The lineup item ID
	 * @param format - Preferred format: 'ts' for direct MPEG-TS, 'hls' for HLS playlist (default)
	 * @param failedChannels - Channels whose stream did not open, to leave out
	 */
	async getStream(
		lineupItemId: string,
		format: 'ts' | 'hls' = 'hls',
		failedChannels: ReadonlySet<string> = new Set()
	): Promise<StreamUrlResolution> {
		// Include format in cache key to prevent collisions between TS and HLS requests
		const cacheKey = `${lineupItemId}:${format}`;

		// Try to use cached stream first
		const cached = this.cache.get(cacheKey);
		if (cached && this.isValid(cached) && !failedChannels.has(cached.channelId)) {
			logger.debug(
				{
					lineupItemId,
					format,
					host: streamHost(cached.url),
					age: Date.now() - cached.createdAt
				},
				'[StreamUrlCache] Using cached URL'
			);
			return this.toResolution(cached);
		}

		// Need to resolve fresh URL - use lock to prevent concurrent resolutions
		return this.resolveWithLock(lineupItemId, format, failedChannels);
	}

	/**
	 * Force refresh a stream URL (useful when current URL is known to be stale)
	 */
	async refreshStream(
		lineupItemId: string,
		format: 'ts' | 'hls' = 'hls'
	): Promise<StreamUrlResolution> {
		const cacheKey = `${lineupItemId}:${format}`;
		this.cache.delete(cacheKey);
		return this.resolveWithLock(lineupItemId, format);
	}

	/**
	 * Check if a cached stream is still valid based on age
	 */
	isValid(cached: CachedStream): boolean {
		const age = Date.now() - cached.createdAt;
		const maxAge = cached.type === 'hls' ? HLS_STREAM_TIMEOUT_MS : DIRECT_STREAM_TIMEOUT_MS;
		return age < maxAge;
	}

	/**
	 * Get cache entry without validation (for checking existence/type)
	 */
	getCached(lineupItemId: string, format: 'ts' | 'hls' = 'hls'): CachedStream | undefined {
		const cacheKey = `${lineupItemId}:${format}`;
		return this.cache.get(cacheKey);
	}

	/**
	 * Invalidate a cached stream (e.g., on error)
	 */
	invalidate(lineupItemId: string, format?: 'ts' | 'hls'): void {
		if (format) {
			const cacheKey = `${lineupItemId}:${format}`;
			this.cache.delete(cacheKey);
			logger.debug({ lineupItemId, format }, '[StreamUrlCache] Invalidated cache entry');
		} else {
			// Invalidate all formats for this lineup item
			for (const key of this.cache.keys()) {
				if (key.startsWith(`${lineupItemId}:`)) {
					this.cache.delete(key);
				}
			}
			logger.debug({ lineupItemId }, '[StreamUrlCache] Invalidated all cache entries for lineup');
		}
	}

	/**
	 * Clear all cached entries
	 */
	clear(): void {
		this.cache.clear();
		this.locks.clear();
		logger.info('[StreamUrlCache] Cache cleared');
	}

	/**
	 * Resolve stream with locking to prevent concurrent requests for same lineup
	 */
	private async resolveWithLock(
		lineupItemId: string,
		format: 'ts' | 'hls' = 'hls',
		failedChannels: ReadonlySet<string> = new Set()
	): Promise<StreamUrlResolution> {
		// Use lineupId only for lock key (format doesn't need separate locks)
		const lockKey = lineupItemId;
		const cacheKey = `${lineupItemId}:${format}`;

		// Wait for any existing lock
		const existingLock = this.locks.get(lockKey);
		if (existingLock) {
			logger.debug({ lineupItemId, format }, '[StreamUrlCache] Waiting for existing resolution');
			await existingLock;
			// After waiting, check cache again (another request may have resolved it)
			const cached = this.cache.get(cacheKey);
			if (cached && this.isValid(cached) && !failedChannels.has(cached.channelId)) {
				return this.toResolution(cached);
			}
		}

		// Create new lock
		let releaseLock: () => void;
		const lockPromise = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		this.locks.set(lockKey, lockPromise);

		try {
			// Double-check cache after acquiring lock
			const cached = this.cache.get(cacheKey);
			if (cached && this.isValid(cached) && !failedChannels.has(cached.channelId)) {
				return this.toResolution(cached);
			}

			// Resolve URL only (no HTTP connection opened)
			logger.debug({ lineupItemId, format }, '[StreamUrlCache] Resolving fresh stream URL');
			const streamService = getLiveTvStreamService();
			const result = await streamService.resolveStream(lineupItemId, format, failedChannels);

			// Learn the host this lineup actually streams from so the segment
			// proxy can refuse anything else.
			try {
				this.allowHost(lineupItemId, new URL(result.url).host.toLowerCase());
			} catch {
				// Non-URL resolution (should not happen): no host to bind.
			}

			if (result.allowPrivateLan) this.privateLanLineups.add(lineupItemId);
			else this.privateLanLineups.delete(lineupItemId);

			// Cache the result
			this.cache.set(cacheKey, {
				url: result.url,
				type: result.type,
				providerHeaders: result.providerHeaders || {},
				accountId: result.accountId,
				channelId: result.channelId,
				providerType: result.providerType,
				createdAt: Date.now(),
				lineupItemId,
				format,
				allowPrivateLan: result.allowPrivateLan
			});

			logger.debug(
				{
					lineupItemId,
					format,
					host: streamHost(result.url),
					type: result.type
				},
				'[StreamUrlCache] URL resolved and cached'
			);

			return result;
		} finally {
			// Release lock
			this.locks.delete(lockKey);
			releaseLock!();
		}
	}

	/**
	 * Convert cache entry to StreamUrlResolution
	 */
	private toResolution(cached: CachedStream): StreamUrlResolution {
		return {
			url: cached.url,
			type: cached.type,
			accountId: cached.accountId,
			channelId: cached.channelId,
			lineupItemId: cached.lineupItemId,
			providerType: cached.providerType as LiveTvProviderType,
			providerHeaders: cached.providerHeaders,
			allowPrivateLan: cached.allowPrivateLan
		};
	}
}

// Singleton instance
let cacheInstance: StreamUrlCache | null = null;

export function getStreamUrlCache(): StreamUrlCache {
	if (!cacheInstance) {
		cacheInstance = new StreamUrlCache();
	}
	return cacheInstance;
}

// Export for testing
export { StreamUrlCache, HLS_STREAM_TIMEOUT_MS, DIRECT_STREAM_TIMEOUT_MS };
