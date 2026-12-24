/**
 * Live TV Stream Service
 *
 * Main orchestration service for Live TV streaming.
 * Handles stream URL resolution with failover support across multiple provider types.
 * Supports Stalker Portal, XStream Codes, and M3U playlist sources.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { channelLineupService } from '#lib/server/livetv/lineup/ChannelLineupService.js';
import { getProvider } from '#lib/server/livetv/providers/index.js';
import { recordToAccount } from '#lib/server/livetv/LiveTvAccountManager.js';
import { db } from '#lib/server/db/index.js';
import { livetvAccounts } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { resolveAndValidateUrl, isPrivateLanIpv4 } from '#lib/server/http/ssrf-protection.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import { ValidationError, ExternalServiceError } from '#lib/errors/index.js';
import { parseRetryAfter } from '#lib/server/indexers/http/RetryPolicy.js';
import { STB_USER_AGENT } from '#lib/server/livetv/stalker/StalkerPortalClient.js';
import type {
	FetchStreamResult,
	StreamError,
	CachedChannel,
	LiveTvProviderType
} from '#lib/types/livetv.js';
import { ProviderBusyError } from './provider-busy.js';
import { streamHost } from './stream-host.js';

const logger = createChildLogger({ module: 'LiveTvStreamService' });

/**
 * Result of resolving a stream URL (without opening an HTTP connection)
 */
export interface StreamUrlResolution {
	url: string;
	type: 'hls' | 'direct' | 'unknown';
	accountId: string;
	channelId: string;
	lineupItemId: string;
	providerType: LiveTvProviderType;
	providerHeaders?: Record<string, string>;
	/** The owning account's opt-in to allow this stream to resolve to an RFC1918 LAN address. */
	allowPrivateLan: boolean;
}

/**
 * Result of fetching a URL with redirect tracking.
 * Includes the final URL after all redirects were followed.
 */
export interface FetchFromUrlResult {
	response: Response;
	/** The final URL after following all redirects (same as input if no redirects) */
	finalUrl: string;
}

/**
 * Stream source info for failover
 */
interface StreamSource {
	accountId: string;
	channelId: string;
	channel: CachedChannel;
	providerType: LiveTvProviderType;
}

/** How many other listings of a channel are tried once its own sources failed. */
const MAX_OTHER_LISTINGS = 2;

/** How long a source stays the first choice after the last request for it. */
const KEEP_SOURCE_MS = 60_000;

export class LiveTvStreamService implements BackgroundService {
	readonly name = 'LiveTvStreamService';
	private _status: ServiceStatus = 'pending';
	private _error?: Error;

	// Metrics
	private totalResolutions = 0;
	private failovers = 0;

	/** The channel each lineup item was last streamed from. */
	private currentChannels = new Map<string, { channelId: string; at: number }>();

	get status(): ServiceStatus {
		return this._status;
	}

	get error(): Error | undefined {
		return this._error;
	}

	/**
	 * Start the service (non-blocking)
	 * Implements BackgroundService.start()
	 */
	start(): void {
		if (this._status === 'ready' || this._status === 'starting') {
			logger.debug('LiveTvStreamService already running');
			return;
		}

		this._status = 'starting';
		logger.info('Starting LiveTvStreamService');

		// Service initialization is synchronous for this service
		setImmediate(() => {
			this._status = 'ready';
			logger.info('LiveTvStreamService ready');
		});
	}

	/**
	 * Stop the service gracefully
	 * Implements BackgroundService.stop()
	 */
	async stop(): Promise<void> {
		if (this._status === 'pending') {
			return;
		}

		logger.info('Stopping LiveTvStreamService');
		this._status = 'pending';
		logger.info('LiveTvStreamService stopped');
	}

	/**
	 * Resolve stream URL and metadata without opening an HTTP connection.
	 * Returns everything needed to fetch the stream (URL, headers, type).
	 *
	 * Used by StreamUrlCache to cache URL resolution results, and by the
	 * route handler to determine stream type before deciding how to proxy.
	 *
	 * Sources are tried in this order: the one the viewers are on, the channel
	 * itself, the backups the user picked, then the same channel in another
	 * listing of its account.
	 *
	 * @param lineupItemId - The lineup item ID
	 * @param format - Preferred format: 'ts' for direct MPEG-TS, 'hls' for HLS playlist (default)
	 * @param failedChannels - Channels whose stream did not open, to leave out
	 */
	async resolveStream(
		lineupItemId: string,
		format: 'ts' | 'hls' = 'hls',
		failedChannels: ReadonlySet<string> = new Set()
	): Promise<StreamUrlResolution> {
		this.totalResolutions++;

		// Get lineup item with backups (single DB query - includes channel data)
		const item = await channelLineupService.getChannelWithBackups(lineupItemId);
		if (!item) {
			throw this.createError('LINEUP_ITEM_NOT_FOUND', `Lineup item not found: ${lineupItemId}`);
		}

		const sources: StreamSource[] = [item, ...item.backups].map((source) => ({
			accountId: source.accountId,
			channelId: source.channelId,
			channel: source.channel,
			providerType: source.providerType
		}));

		// Looked up only once the sources the user chose are used up.
		let addedOtherListings = false;
		const addOtherListings = async () => {
			if (addedOtherListings) return;
			addedOtherListings = true;
			const known = new Set(sources.map((source) => source.channelId));
			for (const channel of await channelLineupService.getOtherListings(
				item.channel,
				MAX_OTHER_LISTINGS
			)) {
				if (known.has(channel.id)) continue;
				sources.push({
					accountId: channel.accountId,
					channelId: channel.id,
					channel,
					providerType: channel.providerType
				});
			}
		};

		const current = this.currentChannel(lineupItemId);
		if (current && !failedChannels.has(current)) {
			if (!sources.some((source) => source.channelId === current)) await addOtherListings();
			const index = sources.findIndex((source) => source.channelId === current);
			if (index > 0) sources.unshift(...sources.splice(index, 1));
		}

		// Try each source
		const errors: Array<{ source: StreamSource; error: Error }> = [];

		for (let i = 0; ; i++) {
			if (i >= sources.length) await addOtherListings();
			const source = sources[i];
			if (!source) break;
			if (failedChannels.has(source.channelId)) continue;

			try {
				const result = await this.resolveFromSource(source, lineupItemId, format);

				if (source.channelId !== item.channelId && source.channelId !== current) {
					this.failovers++;
					logger.info(
						{
							lineupItemId,
							backupAccountId: source.accountId,
							backupChannel: source.channel.name,
							failoverCount: this.failovers
						},
						'Used backup source'
					);
				}

				return result;
			} catch (error) {
				const err = error instanceof Error ? error : new Error(String(error));
				errors.push({ source, error: err });

				logger.warn(
					{
						accountId: source.accountId,
						channelId: source.channelId,
						error: err.message
					},
					'Source failed'
				);
			}
		}

		// All sources failed
		const errorMessages = errors
			.map((e) => `[${sources.indexOf(e.source)}] ${e.error.message}`)
			.join('; ');
		throw this.createError(
			'ALL_SOURCES_FAILED',
			`All ${sources.length} sources failed: ${errorMessages}`,
			item.accountId,
			item.channelId,
			sources.length
		);
	}

	/**
	 * Note the source a lineup item streams from. The next playlist requests stay
	 * on it: going back to a source that failed would interrupt the picture each
	 * time.
	 */
	keepSource(lineupItemId: string, channelId: string): void {
		this.currentChannels.set(lineupItemId, { channelId, at: Date.now() });
	}

	private currentChannel(lineupItemId: string): string | null {
		const current = this.currentChannels.get(lineupItemId);
		if (!current) return null;
		if (Date.now() - current.at < KEEP_SOURCE_MS) return current.channelId;
		this.currentChannels.delete(lineupItemId);
		return null;
	}

	/**
	 * Fetch stream - resolves URL and fetches the actual content.
	 * For backward compatibility with callers that need the full Response.
	 */
	async fetchStream(lineupItemId: string): Promise<FetchStreamResult> {
		const resolved = await this.resolveStream(lineupItemId);
		const { response } = await this.fetchFromUrl(
			resolved.url,
			resolved.providerType,
			resolved.providerHeaders,
			undefined,
			resolved.allowPrivateLan
		);

		return {
			...resolved,
			response
		};
	}

	/**
	 * Resolve stream URL from a single source (no HTTP fetch)
	 */
	private async resolveFromSource(
		source: StreamSource,
		lineupItemId: string,
		format: 'ts' | 'hls' = 'hls'
	): Promise<StreamUrlResolution> {
		const { accountId, channelId, channel, providerType } = source;

		// Get account
		const accountRecord = await db
			.select()
			.from(livetvAccounts)
			.where(eq(livetvAccounts.id, accountId))
			.limit(1)
			.then((rows) => rows[0]);

		if (!accountRecord) {
			throw this.createError('ACCOUNT_NOT_FOUND', `Account not found: ${accountId}`, accountId);
		}

		if (!accountRecord.enabled) {
			throw new ValidationError(`Account is disabled: ${accountId}`);
		}

		const account = recordToAccount(accountRecord);
		const allowPrivateLan = account.allowLocalNetwork;

		// Get the appropriate provider and resolve stream URL
		const provider = getProvider(providerType);
		const resolutionResult = await provider.resolveStreamUrl(account, channel, format);

		if (!resolutionResult.success || !resolutionResult.url) {
			throw new ExternalServiceError(
				providerType,
				resolutionResult.error || 'Failed to resolve stream URL',
				502
			);
		}

		const streamUrl = resolutionResult.url;

		// SSRF protection: validate resolved URL (with DNS resolution)
		const safetyCheck = await resolveAndValidateUrl(streamUrl, { allowPrivateLan });
		if (!safetyCheck.safe) {
			logger.warn(
				{
					host: streamHost(streamUrl)
				},
				'Blocked unsafe stream URL'
			);
			throw new ValidationError(
				`Stream blocked: ${safetyCheck.reason}.${localNetworkHint(streamUrl, safetyCheck.reason, allowPrivateLan)}`
			);
		}

		logger.debug(
			{
				host: streamHost(streamUrl),
				type: resolutionResult.type,
				providerType
			},
			'Stream URL resolved'
		);

		return {
			url: streamUrl,
			type: resolutionResult.type,
			accountId,
			channelId,
			lineupItemId,
			providerType,
			providerHeaders: resolutionResult.headers,
			allowPrivateLan
		};
	}

	/**
	 * Fetch a stream from a resolved URL with SSRF-safe redirect handling.
	 * Used after resolveStream() when we need the actual HTTP response.
	 * Returns both the response and the final URL after all redirects.
	 */
	async fetchFromUrl(
		streamUrl: string,
		providerType: string,
		providerHeaders?: Record<string, string>,
		signal?: AbortSignal,
		allowPrivateLan = false
	): Promise<FetchFromUrlResult> {
		throwIfAborted(signal);
		const initialSafetyCheck = await resolveAndValidateUrl(streamUrl, { allowPrivateLan });
		throwIfAborted(signal);
		if (!initialSafetyCheck.safe) {
			throw new ValidationError(
				`Stream URL blocked: ${initialSafetyCheck.reason}${localNetworkHint(streamUrl, initialSafetyCheck.reason, allowPrivateLan)}`
			);
		}

		const requestHeaders: Record<string, string> = {
			'User-Agent': STB_USER_AGENT,
			Accept: '*/*',
			...providerHeaders
		};

		// Fetch with manual redirect handling for SSRF protection
		const MAX_STREAM_REDIRECTS = 5;
		let currentStreamUrl = streamUrl;
		let redirectCount = 0;
		const visitedUrls = new Set<string>();
		let response: Response;

		while (true) {
			if (visitedUrls.has(currentStreamUrl)) {
				throw new ExternalServiceError(providerType, 'Redirect loop detected', 508);
			}
			visitedUrls.add(currentStreamUrl);

			if (redirectCount >= MAX_STREAM_REDIRECTS) {
				throw new ExternalServiceError(providerType, 'Too many redirects', 508);
			}

			response = await fetch(currentStreamUrl, {
				headers: requestHeaders,
				redirect: 'manual',
				signal
			});

			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get('location');
				if (location) {
					await response.body?.cancel();
					const redirectUrl = new URL(location, currentStreamUrl).toString();
					const redirectSafetyCheck = await resolveAndValidateUrl(redirectUrl, {
						allowPrivateLan
					});
					if (!redirectSafetyCheck.safe) {
						logger.warn(
							{
								host: streamHost(redirectUrl),
								reason: redirectSafetyCheck.reason
							},
							'Blocked unsafe stream redirect'
						);
						throw new ValidationError(`Stream redirect blocked: ${redirectSafetyCheck.reason}`);
					}
					currentStreamUrl = redirectUrl;
					redirectCount++;
					continue;
				}
			}

			break;
		}

		if (!response.ok) {
			await response.body?.cancel();
			logger.error(
				{
					status: response.status,
					statusText: response.statusText
				},
				'Stream fetch failed'
			);
			const retryAfterMs = response.status === 429 && parseRetryAfter(response.headers);
			if (retryAfterMs) throw new ProviderBusyError(providerType, retryAfterMs);
			throw new ExternalServiceError(
				providerType,
				`Upstream error: ${response.status}`,
				response.status
			);
		}

		return { response, finalUrl: currentStreamUrl };
	}

	/**
	 * Create a typed stream error
	 */
	private createError(
		code: StreamError['code'],
		message: string,
		accountId?: string,
		channelId?: string,
		attempts?: number
	): StreamError {
		const error = new Error(message) as StreamError;
		error.code = code;
		error.accountId = accountId;
		error.channelId = channelId;
		error.attempts = attempts;
		return error;
	}

	/**
	 * Get service metrics
	 */
	getMetrics(): {
		totalResolutions: number;
		failovers: number;
	} {
		return {
			totalResolutions: this.totalResolutions,
			failovers: this.failovers
		};
	}

	/**
	 * Shutdown service - cleanup resources
	 */
	shutdown(): void {
		logger.info('Service shutdown');
	}
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/**
 * Only points at the toggle when the block is specifically an RFC1918
 * address - loopback, link-local/cloud-metadata, multicast, and other
 * reserved ranges stay blocked regardless, so the hint would be misleading
 * there.
 */
function localNetworkHint(
	url: string,
	reason: string | undefined,
	allowPrivateLan: boolean
): string {
	if (allowPrivateLan || !reason) return '';
	const resolvedMatch = reason.match(/private IP: ([\d.]+)/i);
	let address = resolvedMatch?.[1];
	if (!address) {
		try {
			address = new URL(url).hostname;
		} catch {
			return '';
		}
	}
	return isPrivateLanIpv4(address)
		? ' Enable "Allow local network streams" on this account to allow this.'
		: '';
}

// Singleton instance
let streamServiceInstance: LiveTvStreamService | null = null;

/**
 * Get the singleton LiveTvStreamService instance
 */
export function getLiveTvStreamService(): LiveTvStreamService {
	if (!streamServiceInstance) {
		streamServiceInstance = new LiveTvStreamService();
	}
	return streamServiceInstance;
}

export type { FetchStreamResult };
