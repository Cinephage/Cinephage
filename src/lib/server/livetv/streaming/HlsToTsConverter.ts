/**
 * HLS-to-TS Converter
 *
 * Converts an HLS live stream into a continuous MPEG-TS byte stream for
 * media server consumption (Jellyfin, Plex, Emby).
 *
 * BACKGROUND / WHY THIS EXISTS:
 * Media servers' M3U tuners (e.g. Jellyfin's HDHomeRun/M3U tuner) expect a
 * continuous MPEG-TS byte stream when tuning to a channel. They cannot consume
 * HLS playlists directly. Meanwhile, stalker portal IPTV providers enforce
 * single-use play_tokens with per-token session time limits (~24 seconds of
 * wall-clock streaming in raw TS mode). When the TS connection drops and
 * reconnects with a new token, the server replays ~20 seconds of overlapping
 * content from its internal buffer origin, creating a visible 30-45 second
 * loop for the viewer.
 *
 * HLS mode avoids the replay problem entirely because:
 * - Each playlist fetch consumes a token but returns independently-addressable
 *   segment URLs (hash-based paths on the backend, e.g. /hls/{hash}/xxx.ts)
 * - Segments are fetchable without additional auth after the initial redirect
 * - Calling createLink() again yields a fresh token and a new playlist with
 *   overlapping + new segments, tracked by EXT-X-MEDIA-SEQUENCE
 *
 * This converter bridges the gap: it speaks HLS to the portal (avoiding
 * replay) and speaks continuous TS to the media server (meeting its format
 * expectation).
 *
 * FLOW:
 * 1. Resolve a fresh stream URL via createLink (new play_token)
 * 2. Fetch the HLS playlist (consumes the token on 302 redirect)
 * 3. If master playlist detected, fetch the best quality variant
 * 4. Parse segment URLs from the media playlist
 * 5. Download segments in order, skipping already-delivered ones
 * 6. Write segment bytes to the output ReadableStream, with the sound put in
 *    when the channel publishes it apart from the pictures (SeparateAudio),
 *    and the times moved onto one timeline where another clock begins
 *    (ProgramTimeline)
 * 7. Wait for half the target duration, then ask for the media playlist again.
 *    A stalker token is good for one request, so those repeat from step 1. The
 *    others do so only when the playlist fails or gets no new segments.
 *
 * SEGMENT TRACKING:
 * Uses EXT-X-MEDIA-SEQUENCE + position to assign a global sequence number
 * to each segment. Only segments with sequence > lastDelivered are fetched.
 * This prevents duplicate content even across playlist refreshes with
 * overlapping segment lists.
 *
 * ERROR HANDLING:
 * - Individual segment fetch failures are logged and skipped (stream continues)
 * - Playlist-level errors trigger exponential backoff (1s, 2s, 4s, 8s, 16s)
 * - After maxConsecutiveErrors (default 5), the stream terminates with an error
 * - Client disconnect (AbortSignal) cleanly cancels the loop
 */

import { createChildLogger } from '#lib/logging/index.js';
import { openLiveStream, portalRefusesHls } from './open-live-stream.js';
import { unwrapCamoSegment, CamoUnwrapError } from './camo-unwrap.js';
import { mergePlaylistUnwrapHeaders } from './playlist-unwrap.js';
import { resolveHlsUrl } from '#lib/server/streaming/utils/hls-rewrite.js';
import { fetchWithTimeout, UnsafeUrlError } from '#lib/server/http/ssrf-protection.js';
import { inspectStream, readPlaylist } from './inspect-stream.js';
import { ProviderBusyError } from './provider-busy.js';
import { streamHost } from './stream-host.js';
import {
	AES_128_KEY_BYTES,
	decryptAes128,
	parseHlsAttributes,
	SegmentKeys,
	type SegmentEncryption
} from './segment-encryption.js';
import { findAudioPlaylist, SeparateAudio } from './separate-audio.js';
import { ProgramLayout } from './program-layout.js';
import { ProgramTimeline } from './program-timeline.js';

const logger = createChildLogger({ module: 'HlsToTsConverter' });

/** Parsed segment from an HLS playlist */
export interface HlsSegment {
	url: string;
	duration: number;
	sequence: number;
	/** Discontinuity sequence number; only set when the playlist gives one */
	discontinuity?: number;
	/** An `EXT-X-DISCONTINUITY` stands before it */
	startsStretch?: boolean;
	/** Set when an `EXT-X-KEY` applies; its `uri` is absolute */
	encryption?: SegmentEncryption;
}

/** Parsed HLS playlist metadata */
interface ParsedPlaylist {
	segments: HlsSegment[];
	mediaSequence: number;
	targetDuration: number;
	/** No segment will be added: a recording rather than a channel */
	ended: boolean;
}

/** A media playlist as it was served, and how to ask for it again */
interface MediaPlaylist {
	text: string;
	/** Address to ask again */
	url: string;
	/** Address that answered after redirects, which relative segments belong to */
	finalUrl: string;
	providerHeaders?: Record<string, string>;
	allowPrivateLan: boolean;
	/** Address of the sound's own playlist, when the segments come without sound */
	audioUrl?: string;
}

/** HLS variant stream from a master playlist */
interface HlsVariant {
	url: string;
	bandwidth: number;
	resolution?: string;
	codecs?: string;
	/** The group of its audio renditions */
	audioGroup?: string;
}

/**
 * Parse an HLS media playlist into structured segment data.
 *
 * @param playlistText - Raw HLS playlist text
 * @param playlistUrl - The final URL of the playlist (after redirects) for resolving relative URLs
 * @returns Parsed playlist with segments and metadata
 */
function parseHlsPlaylist(playlistText: string, playlistUrl: string): ParsedPlaylist {
	const lines = playlistText.split('\n');
	const segments: HlsSegment[] = [];

	let mediaSequence = 0;
	let targetDuration = 10;
	let currentDuration = 0;
	let segmentIndex = 0;
	let discontinuity: number | undefined;
	let startsStretch = false;
	const keys = new SegmentKeys();

	const base = new URL(playlistUrl);
	const basePath = base.pathname.substring(0, base.pathname.lastIndexOf('/') + 1);

	for (const line of lines) {
		const trimmed = line.trim();

		if (trimmed.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
			mediaSequence = parseInt(trimmed.split(':')[1], 10) || 0;
		} else if (trimmed.startsWith('#EXT-X-TARGETDURATION:')) {
			targetDuration = parseInt(trimmed.split(':')[1], 10) || 10;
		} else if (trimmed.startsWith('#EXTINF:')) {
			// Parse duration: #EXTINF:10.243556,
			const durationStr = trimmed.substring(8).split(',')[0];
			currentDuration = parseFloat(durationStr) || 0;
		} else if (trimmed.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
			discontinuity = parseInt(trimmed.split(':')[1], 10) || 0;
		} else if (trimmed === '#EXT-X-DISCONTINUITY') {
			startsStretch = true;
			if (discontinuity !== undefined) discontinuity++;
		} else if (trimmed.startsWith('#EXT-X-KEY:')) {
			keys.add(trimmed);
		} else if (trimmed && !trimmed.startsWith('#')) {
			// This is a segment URL line
			const absoluteUrl = resolveHlsUrl(trimmed, base, basePath);
			const sequence = mediaSequence + segmentIndex;
			const encryption = keys.forSegment(sequence);
			if (encryption && 'uri' in encryption) {
				encryption.uri = resolveHlsUrl(encryption.uri, base, basePath);
			}
			segments.push({
				url: absoluteUrl,
				duration: currentDuration,
				sequence,
				discontinuity,
				startsStretch,
				encryption
			});
			startsStretch = false;
			segmentIndex++;
			currentDuration = 0;
		}
	}

	const ended = playlistText.includes('#EXT-X-ENDLIST');
	return { segments, mediaSequence, targetDuration, ended };
}

/** The segments to start with: the latest ones, enough to begin without a pause. */
function startOf({ segments, ended }: ParsedPlaylist, startSeconds = START_SECONDS): HlsSegment[] {
	if (ended) return segments;
	let first = segments.length;
	let seconds = 0;
	while (first > 0 && (seconds < startSeconds || segments.length - first < START_SEGMENTS)) {
		first--;
		seconds += segments[first].duration;
	}
	return segments.slice(first);
}

/** From the start of a segment to the end of its playlist */
function secondsFrom(segment: HlsSegment, { segments }: ParsedPlaylist): number {
	return segments
		.slice(segments.indexOf(segment))
		.reduce((seconds, { duration }) => seconds + duration, 0);
}

/**
 * Check if the playlist is a master playlist (contains variant streams)
 */
function isMasterPlaylist(playlistText: string): boolean {
	return playlistText.includes('#EXT-X-STREAM-INF');
}

/**
 * Parse an HLS master playlist and extract variant streams.
 *
 * @param playlistText - Raw master playlist text
 * @param playlistUrl - The final URL of the playlist for resolving relative URLs
 * @returns Array of variant streams sorted by bandwidth (highest first)
 */
function parseMasterPlaylist(playlistText: string, playlistUrl: string): HlsVariant[] {
	const lines = playlistText.split('\n');
	const variants: HlsVariant[] = [];

	const base = new URL(playlistUrl);
	const basePath = base.pathname.substring(0, base.pathname.lastIndexOf('/') + 1);

	let currentVariant: Partial<HlsVariant> = {};

	for (const line of lines) {
		const trimmed = line.trim();

		if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
			// Parse variant attributes: BANDWIDTH, RESOLUTION, CODECS
			const attributes = trimmed.substring(18); // Remove '#EXT-X-STREAM-INF:'

			// Extract BANDWIDTH
			const bandwidthMatch = attributes.match(/BANDWIDTH=(\d+)/);
			currentVariant.bandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;

			// Extract RESOLUTION
			const resolutionMatch = attributes.match(/RESOLUTION=(\d+x\d+)/);
			currentVariant.resolution = resolutionMatch ? resolutionMatch[1] : undefined;

			// Extract CODECS
			const codecsMatch = attributes.match(/CODECS="([^"]+)"/);
			currentVariant.codecs = codecsMatch ? codecsMatch[1] : undefined;

			currentVariant.audioGroup = parseHlsAttributes(trimmed).get('AUDIO');
		} else if (trimmed && !trimmed.startsWith('#') && currentVariant.bandwidth !== undefined) {
			// This is a variant URL line
			const absoluteUrl = resolveHlsUrl(trimmed, base, basePath);
			variants.push({
				url: absoluteUrl,
				bandwidth: currentVariant.bandwidth || 0,
				resolution: currentVariant.resolution,
				codecs: currentVariant.codecs,
				audioGroup: currentVariant.audioGroup
			});
			currentVariant = {};
		}
	}

	// Sort by bandwidth (highest first)
	variants.sort((a, b) => b.bandwidth - a.bandwidth);

	return variants;
}

/**
 * Select the best variant from a master playlist.
 * Prefers variants with video codecs, falling back to highest bandwidth.
 *
 * @param variants - Array of variant streams (should be sorted by bandwidth desc)
 * @returns The best variant or null if no variants found
 */
function selectBestVariant(variants: HlsVariant[]): HlsVariant | null {
	if (variants.length === 0) {
		return null;
	}

	// Prefer variants with video codecs (avc1, hvc1, etc.)
	// Filter out audio-only streams
	const videoVariants = variants.filter((v) => {
		if (!v.codecs) return true; // Assume video if no codec info
		const hasVideoCodec = /avc1|hvc1|hev1|av01|vp9/.test(v.codecs);
		return hasVideoCodec;
	});

	// Use first video variant, or fallback to first variant overall
	const selected = videoVariants.length > 0 ? videoVariants[0] : variants[0];

	logger.debug(
		{
			bandwidth: selected.bandwidth,
			resolution: selected.resolution,
			codecs: selected.codecs,
			totalVariants: variants.length
		},
		'[HlsToTsConverter] Selected variant from master playlist'
	);

	return selected;
}

/** Options for the HLS-to-TS converter */
export interface HlsToTsConverterOptions {
	/** Lineup item ID for stream URL resolution */
	lineupItemId: string;
	/** The playlist that the request handler already read */
	initialPlaylist?: {
		text: string;
		url: string;
		finalUrl: string;
		channelId: string;
		providerType: string;
		providerHeaders?: Record<string, string>;
		allowPrivateLan?: boolean;
	};
	/** The portal refused HLS: start with its raw TS stream */
	rawTs?: boolean;
	/** How far back a live playlist starts; defaults to START_SECONDS */
	startSeconds?: number;
	/** Timeout for individual segment fetches (ms) */
	segmentFetchTimeoutMs?: number;
	/** Maximum consecutive errors before giving up */
	maxConsecutiveErrors?: number;
	/** AbortSignal to cancel the conversion */
	signal?: AbortSignal;
}

const HLS_REQUEST_HEADERS = {
	'User-Agent':
		'Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 4 rev: 2116 Mobile Safari/533.3',
	Accept: '*/*'
};
const DEFAULT_SEGMENT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;
// How long to wait between playlist refreshes (fraction of target duration)
const PLAYLIST_REFRESH_RATIO = 0.5;
// Minimum interval between playlist refreshes (ms)
const MIN_PLAYLIST_REFRESH_MS = 2_000;
// The same between two requests for a stream that ends by itself
const MIN_REOPEN_MS = 2_000;
// A playlist without a new segment for this many target durations is stuck.
// Live feeds pause: the measured LocalNow channel goes silent for 10 to 30
// seconds every few minutes. Giving up at 3 target durations (18 s at 6 s
// segments) turned each pause into an API reopen plus an extra 8 s of dead
// air, which starved the media server's stream file and made Jellyfin loop.
// Keep polling the same playlist through the pause; the sliding window holds
// the missed segments and they are delivered as soon as the feed moves again.
const STUCK_TARGET_DURATIONS = 10;
// A source may need a moment to get its first segment ready
const EMPTY_PLAYLIST_MS = 5_000;
// Errors in a row after which a source that opens is left for the next one
const ERRORS_BEFORE_NEXT_SOURCE = 2;
// How much of a playlist is sent first. Some list the last hours of a channel.
const START_SECONDS = 20;
const START_SEGMENTS = 3;
/**
 * Media servers read the generated TS into a growing file and fall back to the
 * start of it when it stops growing. The measured LocalNow feed freezes for
 * 10 to 47 s; starting at the back of its 60 s window lets any pause shorter
 * than the stuck threshold pass without the player running dry.
 */
export const MEDIA_SERVER_START_SECONDS = 60;
// A provider that asks to wait for longer than this is asked again anyway
const MAX_BUSY_WAIT_MS = 60_000;
// Playlists in a row that end well before the last segment delivered, after
// which the source counts as numbering its segments anew
const RESTARTED_PLAYLISTS = 3;
const MAX_HLS_REDIRECTS = 5;
const MAX_HLS_SEGMENT_BYTES = 50 * 1024 * 1024;
// The same for sound alone: more than a minute and a half at 640 kbit/s
const MAX_AUDIO_SEGMENT_BYTES = 8 * 1024 * 1024;
// What may wait in memory for a player that stopped reading, such as a paused one
const MAX_WAITING_BYTES = 32 * 1024 * 1024;
const WAITING_CHECK_MS = 500;
// Failed requests for a key, or for the key of one segment, before it is skipped
const KEY_ATTEMPTS = 3;
// Keys rotate, so a conversion that runs for days sees many
const MAX_CACHED_KEYS = 16;

/**
 * Create a ReadableStream that converts an HLS live stream into continuous TS bytes.
 *
 * The stream will continue indefinitely until cancelled (client disconnects)
 * or too many consecutive errors occur. Each playlist refresh cycle requests
 * a new play_token from the portal via createLink(), so the stream is not
 * limited by the portal's per-token session timeout.
 *
 * @param options - Configuration including lineupItemId, timeouts, and abort signal
 * @returns ReadableStream of MPEG-TS bytes suitable for media server consumption
 */
export function createHlsToTsStream(options: HlsToTsConverterOptions): ReadableStream<Uint8Array> {
	const {
		lineupItemId,
		segmentFetchTimeoutMs = DEFAULT_SEGMENT_FETCH_TIMEOUT_MS,
		maxConsecutiveErrors = DEFAULT_MAX_CONSECUTIVE_ERRORS,
		signal,
		initialPlaylist,
		rawTs = false,
		startSeconds = START_SECONDS
	} = options;

	let lastDeliveredSequence = -1;
	let consecutiveErrors = 0;
	let cancelled = false;
	let tsFallbackActive = rawTs;
	/** The channel the last playlist came from; another one numbers its segments its own way */
	let channelId = initialPlaylist?.channelId;
	let pendingInitialPlaylist = initialPlaylist;
	/** The media playlist to ask for again; null when a new address is due */
	let current: MediaPlaylist | null = null;
	/** The channels that opened and then sent nothing of use, for another source to take over */
	const stuckChannels = new Set<string>();
	let lastNewSegmentAt = Date.now();
	let playlistsBehind = 0;
	const segmentKeys: SegmentKeyCache = new Map();
	/** Segments may differ in their PIDs; the player gets those of the first one */
	const programLayout = new ProgramLayout(lineupItemId);
	/** Nor do they have to share one clock */
	const programTimeline = new ProgramTimeline(lineupItemId);
	/** The discontinuity sequence number of the last segment sent */
	let lastDiscontinuity: number | undefined;
	/**
	 * The last key request that failed, and how many in a row were for the same
	 * address or the same segment. A tokened address differs every time.
	 */
	let keyFailure: { uri: string; sequence: number; attempts: number } | undefined;
	/** The sound of the current source, when it comes apart from the pictures */
	let separateAudio: SeparateAudio<HlsSegment> | null = null;
	let audioUrl: string | undefined;
	/** They can change while the address stays the same */
	let audioHeaders: Record<string, string> | undefined;
	/** Whether the address stays good after a request */
	let reusable = false;
	const conversionController = new AbortController();
	const conversionSignal = conversionController.signal;
	const abortConversion = () => {
		cancelled = true;
		conversionController.abort(signal?.reason);
	};

	async function pipeTsStream(
		body: ReadableStream<Uint8Array>,
		controller: ReadableStreamDefaultController<Uint8Array>
	): Promise<boolean> {
		const reader = body.getReader();
		let received = false;
		try {
			while (!cancelled) {
				await waitForReader(controller);
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.length > 0) {
					controller.enqueue(value);
					programTimeline.reset();
					lastDeliveredSequence++;
					consecutiveErrors = 0;
					stuckChannels.clear();
					received = true;
				}
			}
		} catch (error) {
			if (!cancelled) {
				throw error;
			}
		} finally {
			try {
				if (cancelled) await reader.cancel();
			} catch {
				// Upstream may already be closed.
			}
			try {
				reader.releaseLock();
			} catch {
				// Reader may already be released
			}
		}
		return received;
	}

	/** Wait until the player has taken enough of what it was sent; false when it already had. */
	async function waitForReader(
		controller: ReadableStreamDefaultController<Uint8Array>
	): Promise<boolean> {
		if ((controller.desiredSize ?? 1) > 0) return false;
		while (!cancelled && (controller.desiredSize ?? 1) <= 0) {
			await sleep(WAITING_CHECK_MS, conversionSignal);
		}
		// Nothing was fetched meanwhile: that is no fault of the source.
		lastNewSegmentAt = Date.now();
		return true;
	}

	return new ReadableStream<Uint8Array>(
		{
			async start(controller) {
				if (signal?.aborted) {
					abortConversion();
					controller.close();
					return;
				}
				// Listen for abort signal
				if (signal) {
					signal.addEventListener(
						'abort',
						() => {
							abortConversion();
							try {
								controller.close();
							} catch {
								// Already closed
							}
						},
						{ once: true }
					);
				}

				try {
					await runConversionLoop(controller);
				} catch (error) {
					if (!cancelled) {
						const msg = error instanceof Error ? error.message : String(error);
						logger.error(
							{
								err: error,
								...{
									lineupItemId,
									lastDeliveredSequence
								}
							},
							'[HlsToTsConverter] Fatal error in conversion loop'
						);
						try {
							controller.error(new Error(`HLS-to-TS conversion failed: ${msg}`));
						} catch {
							// Already errored/closed
						}
					}
				} finally {
					separateAudio?.close();
				}
			},

			cancel() {
				abortConversion();
				logger.debug({ lineupItemId }, '[HlsToTsConverter] Stream cancelled by consumer');
			}
		},
		new ByteLengthQueuingStrategy({ highWaterMark: MAX_WAITING_BYTES })
	);

	async function runConversionLoop(controller: ReadableStreamDefaultController<Uint8Array>) {
		logger.info({ lineupItemId }, '[HlsToTsConverter] Starting HLS-to-TS conversion');

		while (!cancelled) {
			await waitForReader(controller);
			/** Whether a source answered: what goes wrong from then on is its own fault */
			let answered = current !== null;
			try {
				if (current) {
					current = await refreshPlaylist(current);
				} else {
					let response: Response;
					let playlist: Omit<MediaPlaylist, 'text'>;
					let providerType: string;

					if (pendingInitialPlaylist) {
						const initial = pendingInitialPlaylist;
						pendingInitialPlaylist = undefined;
						response = new Response(initial.text);
						providerType = initial.providerType;
						playlist = {
							url: initial.url,
							finalUrl: initial.finalUrl,
							providerHeaders: initial.providerHeaders,
							allowPrivateLan: initial.allowPrivateLan ?? false
						};
					} else {
						// 1. Resolve a fresh stream URL (new play_token via createLink) and
						// 2. fetch the HLS playlist (or TS stream in fallback mode), from the
						// next source when this one does not answer
						const opened = await openLiveStream(
							lineupItemId,
							tsFallbackActive ? 'ts' : 'hls',
							conversionSignal,
							stuckChannels
						);
						response = opened.response;
						providerType = opened.resolved.providerType;
						playlist = {
							url: opened.resolved.url,
							finalUrl: opened.finalUrl,
							providerHeaders: opened.resolved.providerHeaders,
							allowPrivateLan: opened.resolved.allowPrivateLan
						};

						if (channelId !== undefined && opened.resolved.channelId !== channelId) {
							logger.info({ lineupItemId }, '[HlsToTsConverter] Going on with another source');
							lastDeliveredSequence = -1;
							lastNewSegmentAt = Date.now();
							keyFailure = undefined;
							useAudioOf(null);
							programLayout.sourceChanged();
							programTimeline.startStretch();
						}
						channelId = opened.resolved.channelId;
					}
					answered = true;

					// A backup need not send the same kind of stream as the channel it stands in for.
					// One limit for the first bytes and for the rest of a playlist.
					const readSignal = AbortSignal.any([
						conversionSignal,
						AbortSignal.timeout(segmentFetchTimeoutMs)
					]);
					const { kind, body } = await inspectStream(response, readSignal);
					// A look that was cut short does not tell what the source sends.
					if (readSignal.aborted || kind === 'nothing' || !body) {
						await body?.cancel();
						readSignal.throwIfAborted();
						throw new Error('The source answered without a stream');
					}
					if (kind === 'stream') {
						const startedAt = Date.now();
						const received = await pipeTsStream(body, controller);
						if (!received && !cancelled) throw new Error('TS stream ended without data');
						await sleep(startedAt + MIN_REOPEN_MS - Date.now(), conversionSignal);
						continue;
					}

					const media = await readMediaPlaylist(body, playlist, readSignal);
					reusable = providerType !== 'stalker';
					current = media;
				}
				if (!current) continue;

				const { providerHeaders, allowPrivateLan } = current;
				useAudioOf(current);

				// 5. Parse the media playlist
				const playlist = parseHlsPlaylist(current.text, current.finalUrl);
				if (!reusable) current = null;

				if (playlist.segments.length === 0) {
					logger.warn({ lineupItemId }, '[HlsToTsConverter] Empty playlist');
					current = null;
					if (channelId && Date.now() - lastNewSegmentAt >= EMPTY_PLAYLIST_MS) {
						stuckChannels.add(channelId);
					}
					await sleep(1000, conversionSignal);
					continue;
				}

				// Another encoder or a restarted one may number its segments from the
				// start again. A server that lags a little behind the last one does not.
				const lastSequence = playlist.segments[playlist.segments.length - 1].sequence;
				if (lastSequence < lastDeliveredSequence - playlist.segments.length) {
					playlistsBehind++;
					if (playlistsBehind >= RESTARTED_PLAYLISTS) {
						logger.info(
							{ lineupItemId },
							'[HlsToTsConverter] The source numbers its segments anew'
						);
						lastDeliveredSequence = -1;
						separateAudio?.restart();
						// What started to count anew has most likely set its clock anew.
						programTimeline.startStretch();
					}
				} else {
					playlistsBehind = 0;
				}

				logger.debug(
					{
						lineupItemId,
						segments: playlist.segments.length,
						mediaSequence: playlist.mediaSequence,
						targetDuration: playlist.targetDuration,
						lastDeliveredSequence
					},
					'[HlsToTsConverter] Playlist fetched'
				);

				// 6. Download and pipe new segments
				let newSegmentsDelivered = 0;
				/** A key given up on: not asked for again before the next cycle */
				let deadKey: string | undefined;
				const segments =
					lastDeliveredSequence === -1 ? startOf(playlist, startSeconds) : playlist.segments;

				for (const segment of segments) {
					if (cancelled) break;

					// Skip already-delivered segments
					if (segment.sequence <= lastDeliveredSequence) {
						continue;
					}

					// Told also by the number, as a mark can leave the playlist unseen, and
					// kept until a segment is sent, as this one may be skipped.
					const isNumberedApart =
						lastDiscontinuity !== undefined &&
						segment.discontinuity !== undefined &&
						segment.discontinuity !== lastDiscontinuity;
					if (segment.startsStretch || isNumberedApart) programTimeline.startStretch();

					// By the time a paused player goes on, the playlist lists other segments.
					if (await waitForReader(controller)) break;

					const keyUri =
						segment.encryption && 'uri' in segment.encryption ? segment.encryption.uri : undefined;
					if (keyUri !== undefined && keyUri === deadKey) {
						lastDeliveredSequence = segment.sequence;
						continue;
					}

					const place = {
						discontinuity: segment.discontinuity,
						startsStretch: programTimeline.startsStretch,
						secondsToEnd: secondsFrom(segment, playlist)
					};
					separateAudio?.prepare(place);

					try {
						const rawSegment = await fetchClearSegment(segment, segmentKeys, {
							providerHeaders,
							timeoutMs: segmentFetchTimeoutMs,
							signal: conversionSignal,
							allowPrivateLan
						});

						if (cancelled) break;

						// Some upstreams camouflage segments as images/marker blobs;
						// sniff and unwrap to raw TS before handing bytes downstream.
						const { data, format } = unwrapCamoSegment(rawSegment);
						if (format !== 'plain-ts') {
							logger.debug(
								{
									lineupItemId,
									sequence: segment.sequence,
									format,
									rawSize: rawSegment.byteLength,
									tsSize: data.byteLength
								},
								'[HlsToTsConverter] Unwrapped camouflaged segment'
							);
						}

						const segmentData = separateAudio ? await separateAudio.addTo(data, place) : data;
						if (cancelled) break;

						// Write segment data to the stream
						const delivered = programTimeline.apply(programLayout.apply(segmentData));
						controller.enqueue(delivered);
						lastDiscontinuity = segment.discontinuity;
						lastDeliveredSequence = segment.sequence;
						newSegmentsDelivered++;
						consecutiveErrors = 0;
						keyFailure = undefined;
						deadKey = undefined;
						stuckChannels.clear();

						logger.debug(
							{
								lineupItemId,
								sequence: segment.sequence,
								size: delivered.byteLength,
								duration: segment.duration
							},
							'[HlsToTsConverter] Segment delivered'
						);
					} catch (error) {
						if (cancelled) break;
						if (error instanceof ProtectedContentError) throw error;
						const msg = error instanceof Error ? error.message : String(error);
						if (error instanceof SegmentKeyError && keyUri !== undefined) {
							const again = keyFailure?.uri === keyUri || keyFailure?.sequence === segment.sequence;
							const attempts = again ? keyFailure!.attempts + 1 : 1;
							keyFailure = { uri: keyUri, sequence: segment.sequence, attempts };
							// The key may be there on the next cycle: keep the segment's place.
							if (attempts < KEY_ATTEMPTS) {
								logger.warn(
									{ lineupItemId, sequence: segment.sequence, error: msg },
									'[HlsToTsConverter] Segment key fetch failed, trying again'
								);
								break;
							}
							deadKey = keyUri;
						}
						if (error instanceof CamoUnwrapError) {
							// Unknown container magic - upstream rotates experiments, so
							// surface the leading bytes for triage instead of failing
							// silently as a generic segment error.
							logger.warn(
								{
									lineupItemId,
									sequence: segment.sequence,
									host: streamHost(segment.url),
									byteLength: error.byteLength,
									prefixHex: error.prefixHex
								},
								'[HlsToTsConverter] Unrecognized camouflaged segment format'
							);
						}
						logger.warn(
							{
								lineupItemId,
								sequence: segment.sequence,
								host: streamHost(segment.url),
								error: msg
							},
							'[HlsToTsConverter] Segment fetch failed, skipping'
						);
						// Skip this segment and continue with the next
						lastDeliveredSequence = segment.sequence;
					}
				}

				if (cancelled) break;

				// 7. Calculate wait time before next playlist refresh
				// Use half the target duration, but at least MIN_PLAYLIST_REFRESH_MS
				const refreshInterval = Math.max(
					playlist.targetDuration * 1000 * PLAYLIST_REFRESH_RATIO,
					MIN_PLAYLIST_REFRESH_MS
				);

				if (newSegmentsDelivered > 0) {
					lastNewSegmentAt = Date.now();
				} else if (
					Date.now() - lastNewSegmentAt >=
					playlist.targetDuration * 1000 * STUCK_TARGET_DURATIONS
				) {
					logger.warn({ lineupItemId }, '[HlsToTsConverter] The playlist got stuck, reopening');
					lastNewSegmentAt = Date.now();
					if (channelId) stuckChannels.add(channelId);
					current = null;
				} else {
					// No new segments - playlist hasn't advanced yet, wait a bit
					logger.debug(
						{
							lineupItemId,
							waitMs: refreshInterval
						},
						'[HlsToTsConverter] No new segments, waiting'
					);
				}

				await sleep(refreshInterval, conversionSignal);
				consecutiveErrors = 0;
			} catch (error) {
				if (cancelled) break;

				// A portal that rejects HLS outright (4XX) may still stream raw TS
				if (!tsFallbackActive && lastDeliveredSequence === -1 && portalRefusesHls(error)) {
					logger.info({ lineupItemId }, '[HlsToTsConverter] HLS rejected by portal, using raw TS');
					tsFallbackActive = true;
					consecutiveErrors = 0;
					continue;
				}

				// Nothing will change for this source: go on with the next one at once.
				if (error instanceof ProtectedContentError) {
					logger.warn(
						{ lineupItemId, method: error.method, keyFormat: error.keyFormat },
						'[HlsToTsConverter] The source is protected in a way that cannot be played'
					);
					current = null;
					if (channelId) stuckChannels.add(channelId);
				}

				consecutiveErrors++;
				const msg = error instanceof Error ? error.message : String(error);
				logger.warn(
					{
						lineupItemId,
						consecutiveErrors,
						maxConsecutiveErrors,
						error: msg
					},
					'[HlsToTsConverter] Playlist cycle error'
				);

				if (consecutiveErrors >= maxConsecutiveErrors) {
					throw new Error(`Too many consecutive errors (${consecutiveErrors}): ${msg}`, {
						cause: error
					});
				}

				// It opens, so it would be the first choice each time.
				if (answered && channelId && consecutiveErrors >= ERRORS_BEFORE_NEXT_SOURCE) {
					stuckChannels.add(channelId);
				}

				// Exponential backoff: 1s, 2s, 4s, 8s, 16s
				const backoff =
					error instanceof ProviderBusyError
						? Math.min(error.retryAfterMs, MAX_BUSY_WAIT_MS)
						: Math.min(1000 * Math.pow(2, consecutiveErrors - 1), 16000);
				await sleep(backoff, conversionSignal);
			}
		}

		// Clean exit
		if (!cancelled) {
			try {
				controller.close();
			} catch {
				// Already closed
			}
		}

		logger.info(
			{
				lineupItemId,
				lastDeliveredSequence,
				cancelled
			},
			'[HlsToTsConverter] Conversion loop ended'
		);
	}

	/** Load the sound that belongs to a playlist from now on, if it comes apart. */
	function useAudioOf(media: MediaPlaylist | null): void {
		audioHeaders = media?.providerHeaders;
		if (media?.audioUrl === audioUrl) return;
		audioUrl = media?.audioUrl;
		if (!media || !audioUrl) {
			separateAudio?.close();
			separateAudio = null;
			return;
		}

		const { allowPrivateLan } = media;
		const url = audioUrl;
		const source = {
			async readPlaylist(signal: AbortSignal) {
				const read = await fetchMediaPlaylist(
					{ url, providerHeaders: audioHeaders, allowPrivateLan },
					signal
				);
				return parseHlsPlaylist(read.text, read.finalUrl);
			},
			readSegment: (segment: HlsSegment, signal: AbortSignal) =>
				fetchClearSegment(segment, segmentKeys, {
					providerHeaders: audioHeaders,
					timeoutMs: segmentFetchTimeoutMs,
					signal,
					allowPrivateLan,
					maxBytes: MAX_AUDIO_SEGMENT_BYTES
				})
		};
		if (separateAudio) separateAudio.moveTo(source);
		else separateAudio = new SeparateAudio(lineupItemId, source, conversionSignal);
	}

	/** Read the playlist a source answered with, or its best variant when it lists several. */
	async function readMediaPlaylist(
		body: ReadableStream<Uint8Array>,
		playlist: Omit<MediaPlaylist, 'text'>,
		signal: AbortSignal
	): Promise<MediaPlaylist> {
		const text = await readPlaylist(body, signal);
		// A read that is cut short ends like a complete one.
		signal.throwIfAborted();

		if (!text.includes('#EXTM3U')) {
			throw new Error('Invalid HLS playlist (no #EXTM3U header)');
		}

		// The playlist states which unwrap scheme it was actually served
		// with (a detail-time value can be stale after a feed fallback).
		const providerHeaders = mergePlaylistUnwrapHeaders(playlist.providerHeaders, text);

		// 4. Check if this is a master playlist and fetch the best variant
		if (!isMasterPlaylist(text)) return { ...playlist, providerHeaders, text };

		logger.debug(
			{ lineupItemId },
			'[HlsToTsConverter] Detected master playlist, selecting best variant'
		);
		const selected = selectBestVariant(parseMasterPlaylist(text, playlist.finalUrl));
		if (!selected) {
			throw new Error('Master playlist has no valid variants');
		}

		const audioUri = selected.audioGroup && findAudioPlaylist(text, selected.audioGroup);
		const variant = await fetchMediaPlaylist({
			...playlist,
			providerHeaders,
			url: selected.url,
			audioUrl: audioUri ? resolveHlsUrl(audioUri, new URL(playlist.finalUrl), '') : undefined
		});
		logger.debug(
			{ lineupItemId, host: streamHost(variant.finalUrl) },
			'[HlsToTsConverter] Fetched variant playlist'
		);
		return variant;
	}

	/** Ask for the media playlist again; null when the source has to be opened anew. */
	async function refreshPlaylist(playlist: MediaPlaylist): Promise<MediaPlaylist | null> {
		try {
			return await fetchMediaPlaylist(playlist);
		} catch (error) {
			if (!cancelled) {
				logger.debug(
					{ lineupItemId, error: error instanceof Error ? error.message : String(error) },
					'[HlsToTsConverter] The playlist is gone, asking for a new address'
				);
			}
			return null;
		}
	}

	async function fetchMediaPlaylist(
		playlist: Omit<MediaPlaylist, 'text' | 'finalUrl'>,
		signal = conversionSignal
	): Promise<MediaPlaylist> {
		const { url, providerHeaders, allowPrivateLan, audioUrl } = playlist;
		const timeout = AbortSignal.timeout(segmentFetchTimeoutMs);
		const { response, finalUrl } = await fetchHlsUrl(
			url,
			{ headers: { ...HLS_REQUEST_HEADERS, ...providerHeaders } },
			AbortSignal.any([signal, timeout]),
			allowPrivateLan
		);

		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`Media playlist fetch failed: ${response.status}`);
		}

		if (!response.body) throw new Error('HLS response has no body');
		const text = await readPlaylist(response.body, signal);
		if (!text.includes('#EXTM3U')) {
			throw new Error('Invalid HLS playlist (no #EXTM3U header)');
		}
		return {
			text,
			url,
			finalUrl,
			providerHeaders: mergePlaylistUnwrapHeaders(providerHeaders, text),
			allowPrivateLan,
			audioUrl
		};
	}
}

/** A segment that is protected in a way that is not decrypted here */
export class ProtectedContentError extends Error {
	constructor(
		readonly method: string,
		readonly keyFormat: string
	) {
		super(`Protected content (${method}, key format ${keyFormat}) cannot be played`);
		this.name = 'ProtectedContentError';
	}
}

/** The key of a segment could not be fetched */
export class SegmentKeyError extends Error {
	constructor(url: string, reason: string) {
		// The address of a key can carry a token, and some errors quote it.
		super(
			`Segment key from ${streamHost(url)}: ${reason.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<address>')}`
		);
		this.name = 'SegmentKeyError';
	}
}

/** Keys fetched so far, by their address; one for each conversion */
export type SegmentKeyCache = Map<string, Uint8Array>;

export interface SegmentRequest {
	providerHeaders?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
	allowPrivateLan?: boolean;
	maxBytes?: number;
}

/**
 * Fetch one segment of a media playlist and decrypt it if the playlist says so.
 *
 * @throws ProtectedContentError, SegmentKeyError, or what went wrong with the
 * segment itself
 */
export async function fetchClearSegment(
	segment: HlsSegment,
	keys: SegmentKeyCache,
	{ providerHeaders, timeoutMs, signal, allowPrivateLan, maxBytes }: SegmentRequest
): Promise<Uint8Array> {
	const { url, encryption } = segment;
	const fetchBytes = (address: string, limit?: number) =>
		fetchSegment(address, providerHeaders, timeoutMs, signal, allowPrivateLan, limit);
	if (!encryption) return fetchBytes(url, maxBytes);
	if ('unsupported' in encryption) {
		const { method, keyFormat } = encryption.unsupported;
		throw new ProtectedContentError(method, keyFormat);
	}

	let key = keys.get(encryption.uri);
	if (!key) {
		try {
			key = await fetchBytes(encryption.uri, AES_128_KEY_BYTES);
		} catch (error) {
			throwIfAborted(signal);
			throw new SegmentKeyError(
				encryption.uri,
				error instanceof Error ? error.message : String(error)
			);
		}
		if (key.byteLength !== AES_128_KEY_BYTES) {
			throw new SegmentKeyError(encryption.uri, `${key.byteLength} bytes instead of a key`);
		}
		if (keys.size >= MAX_CACHED_KEYS) keys.delete(keys.keys().next().value!);
		keys.set(encryption.uri, key);
	}

	const data = await fetchBytes(url, maxBytes);
	try {
		return decryptAes128(data, key, encryption.iv);
	} catch (error) {
		// The key may have changed under the same address.
		keys.delete(encryption.uri);
		throw new Error('Segment decryption failed', { cause: error });
	}
}

/**
 * Fetch a single HLS segment with timeout.
 *
 * Segment URLs on stalker backends use hash-based paths (e.g. /hls/{hash}/xxx.ts)
 * that are independently accessible without auth headers after the initial
 * playlist redirect. The STB User-Agent is still sent for compatibility.
 */
export async function fetchSegment(
	url: string,
	providerHeaders?: Record<string, string>,
	timeoutMs: number = DEFAULT_SEGMENT_FETCH_TIMEOUT_MS,
	externalSignal?: AbortSignal,
	allowPrivateLan = false,
	maxBytes = MAX_HLS_SEGMENT_BYTES
): Promise<Uint8Array> {
	throwIfAborted(externalSignal);
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	const abort = () => controller.abort();
	externalSignal?.addEventListener('abort', abort, { once: true });

	try {
		const { response } = await fetchHlsUrl(
			url,
			{ headers: { ...HLS_REQUEST_HEADERS, ...providerHeaders } },
			controller.signal,
			allowPrivateLan
		);

		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`Segment HTTP ${response.status}`);
		}

		const declaredLength = Number(response.headers.get('content-length'));
		// The declared length of a compressed body says nothing about what is read.
		const compressed = response.headers.has('content-encoding');
		if (!compressed && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
			await response.body?.cancel();
			throw new Error('HLS segment exceeds the maximum allowed size');
		}
		if (!response.body) throw new Error('HLS segment has no body');

		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let bytesRead = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				bytesRead += value.byteLength;
				if (bytesRead > maxBytes) {
					await reader.cancel();
					throw new Error('HLS segment exceeds the maximum allowed size');
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const result = new Uint8Array(bytesRead);
		let offset = 0;
		for (const chunk of chunks) {
			result.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return result;
	} finally {
		clearTimeout(timeout);
		externalSignal?.removeEventListener('abort', abort);
	}
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

async function fetchHlsUrl(
	url: string,
	init: RequestInit,
	signal?: AbortSignal,
	allowPrivateLan = false
): Promise<{ response: Response; finalUrl: string }> {
	let currentUrl = url;
	const visitedUrls = new Set<string>();
	for (let redirectCount = 0; redirectCount <= MAX_HLS_REDIRECTS; redirectCount++) {
		if (visitedUrls.has(currentUrl)) throw new Error('HLS redirect loop detected');
		visitedUrls.add(currentUrl);
		let response: Response;
		try {
			response = await fetchWithTimeout(currentUrl, {
				...init,
				redirect: 'manual',
				signal,
				allowPrivateLan
			});
		} catch (error) {
			if (error instanceof UnsafeUrlError) {
				throw new Error(`HLS URL blocked: ${error.message}`, { cause: error });
			}
			throw error;
		}
		if (response.status < 300 || response.status >= 400) return { response, finalUrl: currentUrl };
		const location = response.headers.get('location');
		if (!location) return { response, finalUrl: currentUrl };
		await response.body?.cancel();
		if (redirectCount === MAX_HLS_REDIRECTS) throw new Error('Too many HLS redirects');
		currentUrl = new URL(location, currentUrl).toString();
	}
	throw new Error('Too many HLS redirects');
}

/** Promise-based sleep that respects cancellation */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timeout = setTimeout(() => {
			signal?.removeEventListener('abort', abort);
			resolve();
		}, ms);
		const abort = () => {
			clearTimeout(timeout);
			signal?.removeEventListener('abort', abort);
			resolve();
		};
		signal?.addEventListener('abort', abort, { once: true });
	});
}
