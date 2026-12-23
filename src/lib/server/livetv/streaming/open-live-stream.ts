/**
 * Opens the stream of a lineup item on the first of its sources that answers.
 *
 * Most providers hand out an address without a request: whether the stream is
 * there shows only when it is opened. So the failover to the backup channels
 * happens here, not where the addresses are made.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { ExternalServiceError } from '#lib/errors/index.js';
import { channelLineupService } from '../lineup/ChannelLineupService.js';
import { ProviderBusyError } from './provider-busy.js';
import { getStreamUrlCache } from './StreamUrlCache.js';
import { getLiveTvStreamService } from './LiveTvStreamService.js';
import type { FetchFromUrlResult, StreamUrlResolution } from './LiveTvStreamService.js';

const logger = createChildLogger({ logDomain: 'livetv' as const });

/** A source that sends nothing for this long is given up for the next one. */
const ANSWER_TIMEOUT_MS = 15_000;
/** The same while a backup waits: the viewer sees nothing in the meantime. */
const ANSWER_TIMEOUT_WITH_BACKUP_MS = 6_000;
/** Longer than this for a busy provider, and players give up before the stream comes. */
const MAX_BUSY_WAIT_MS = 20_000;

export interface OpenedLiveStream extends FetchFromUrlResult {
	resolved: StreamUrlResolution;
}

/**
 * @param stuckChannelId - A channel that answers but sends nothing new: it is
 * taken again only when no other source opens
 */
export async function openLiveStream(
	lineupItemId: string,
	format: 'ts' | 'hls',
	signal?: AbortSignal,
	stuckChannelId?: string
): Promise<OpenedLiveStream> {
	const urlCache = getStreamUrlCache();
	const streamService = getLiveTvStreamService();
	const failedChannels = new Set<string>(stuckChannelId ? [stuckChannelId] : []);
	const retriedChannels = new Set<string>();
	/** Given up early for a backup: they may only be slow. */
	const silentChannels = new Set<string>();
	let answerTimeoutMs =
		(await channelLineupService.getBackupCount(lineupItemId)) > 0
			? ANSWER_TIMEOUT_WITH_BACKUP_MS
			: ANSWER_TIMEOUT_MS;
	/** The first source whose provider asked to come back later. */
	let busy: { channelId: string; until: number } | undefined;
	let firstError: unknown;

	while (true) {
		let resolved: StreamUrlResolution;
		try {
			resolved = await urlCache.getStream(lineupItemId, format, failedChannels);
		} catch (error) {
			if (stuckChannelId) {
				failedChannels.delete(stuckChannelId);
				stuckChannelId = undefined;
				continue;
			}
			if (silentChannels.size > 0) {
				for (const channelId of silentChannels) failedChannels.delete(channelId);
				silentChannels.clear();
				answerTimeoutMs = ANSWER_TIMEOUT_MS;
				continue;
			}
			if (busy && busy.until - Date.now() <= MAX_BUSY_WAIT_MS) {
				await pause(busy.until - Date.now(), signal);
				failedChannels.delete(busy.channelId);
				busy.until = Infinity;
				continue;
			}
			// No source is left. What the first one answered says more.
			throw firstError ?? error;
		}
		if (failedChannels.has(resolved.channelId)) throw firstError;

		// The address may hold a token that this request uses up.
		urlCache.invalidate(lineupItemId);

		try {
			const opened = await fetchInTime(resolved, answerTimeoutMs, signal);
			streamService.keepSource(lineupItemId, resolved.channelId);
			return { ...opened, resolved };
		} catch (error) {
			if (signal?.aborted) throw error;
			firstError ??= error;

			if (error instanceof ProviderBusyError) {
				busy ??= { channelId: resolved.channelId, until: Date.now() + error.retryAfterMs };
			}

			// The cached address may have been used up, and a provider that counts
			// connections may still see the channel the viewer just left.
			const retry =
				isWorthRetrying(error, resolved.providerType) && !retriedChannels.has(resolved.channelId);
			if (retry) retriedChannels.add(resolved.channelId);
			else failedChannels.add(resolved.channelId);
			if (error instanceof NoAnswerError && answerTimeoutMs < ANSWER_TIMEOUT_MS) {
				silentChannels.add(resolved.channelId);
			}

			logger.warn(
				{
					lineupItemId,
					accountId: resolved.accountId,
					channelId: resolved.channelId,
					error: error instanceof Error ? error.message : String(error)
				},
				retry
					? '[LiveTV Stream] The stream did not open, asking for it again'
					: '[LiveTV Stream] The stream did not open, trying the next source'
			);
		}
	}
}

/**
 * True when a portal refuses playlists but may still send the channel as one
 * TS stream. Only Stalker portals tell the two apart.
 */
export function portalRefusesHls(error: unknown): boolean {
	return (
		error instanceof ExternalServiceError &&
		error.context?.service === 'stalker' &&
		error.statusCode >= 400 &&
		error.statusCode < 500 &&
		![401, 403, 404].includes(error.statusCode)
	);
}

/** True when a source that refused the stream may still give it to a second request. */
export function isWorthRetrying(error: unknown, providerType: string): boolean {
	if (!(error instanceof ExternalServiceError) || error instanceof ProviderBusyError) return false;
	// Cinephage has gone through the feeds of the channel by then, and it counts
	// the requests of a server.
	if (providerType.startsWith('cinephage-') && error.statusCode >= 500) return false;
	return providerType === 'stalker' || ![404, 410].includes(error.statusCode);
}

class NoAnswerError extends Error {
	constructor(timeoutMs: number) {
		super(`No answer within ${timeoutMs / 1000} seconds`);
	}
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', abort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', abort, { once: true });
	});
}

/** Fetch the stream, with a limit on the wait for the answer but none on its length. */
async function fetchInTime(
	resolved: StreamUrlResolution,
	timeoutMs: number,
	signal?: AbortSignal
): Promise<FetchFromUrlResult> {
	const wait = new AbortController();
	const timer = setTimeout(() => wait.abort(new NoAnswerError(timeoutMs)), timeoutMs);

	try {
		return await getLiveTvStreamService().fetchFromUrl(
			resolved.url,
			resolved.providerType,
			resolved.providerHeaders,
			signal ? AbortSignal.any([signal, wait.signal]) : wait.signal,
			resolved.allowPrivateLan
		);
	} finally {
		clearTimeout(timer);
	}
}
