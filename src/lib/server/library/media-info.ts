/**
 * Media Info Service
 *
 * Extracts detailed video/audio metadata from media files using ffprobe CLI.
 * This includes codec info, resolution, HDR format, audio channels, languages, and subtitles.
 *
 * Uses ffprobe JSON output instead of native bindings to avoid Vite SSR bundling issues.
 * This follows the same approach used by Sonarr/Radarr.
 */

import { resolutionTier } from '#lib/utils/resolution.js';
import {
	buildStreamInventory,
	detectHdrFormat,
	extractBitDepth,
	getCodecDisplayName,
	getStreamLanguage
} from './stream-inventory.js';
import {
	runFFprobe,
	runFFprobeExtended,
	getPrimaryVideoStream,
	getPrimaryAudioStream,
	getAudioStreams,
	getSubtitleStreams,
	parseFrameRate,
	type FFprobeOptions,
	type FFprobeOutput
} from './ffprobe.js';
import { parseChapters } from './chapters.js';
import { readFile } from 'node:fs/promises';
import type { movieFiles } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { resolveAndValidateUrl } from '#lib/server/http/ssrf-protection.js';
import { describeStrmTargetRejection, getStrmProbeTrustedHosts } from './strm-probe-trust.js';
import { isVideoFile as isBaseVideoFile } from '#lib/config/constants.js';

const logger = createChildLogger({ logDomain: 'scans' as const });

// Type for the mediaInfo JSON field in our schema
type MediaInfo = NonNullable<typeof movieFiles.$inferSelect.mediaInfo>;

const EXTRA_VIDEO_EXTENSIONS = ['.ogv', '.3gp', '.strm'] as const;

export function isVideoFile(filePath: string): boolean {
	return isBaseVideoFile(filePath, EXTRA_VIDEO_EXTENSIONS);
}

function parseStrmUrl(content: string): string | null {
	const lines = content.split(/\r?\n/);
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		return line;
	}
	return null;
}

/**
 * MediaInfoService - Extract metadata from video files using ffprobe
 */
export class MediaInfoService {
	private static instance: MediaInfoService;

	private constructor() {}

	static getInstance(): MediaInfoService {
		if (!MediaInfoService.instance) {
			MediaInfoService.instance = new MediaInfoService();
		}
		return MediaInfoService.instance;
	}

	/**
	 * Extract media information from a video file
	 *
	 * @param filePath - Full path to the video file
	 * @param options - Extraction options
	 * @returns MediaInfo object or null if extraction fails
	 */
	async extractMediaInfo(
		filePath: string,
		options: {
			allowStrmProbe?: boolean;
			onStrmProbeFallback?: (reason: string) => void;
			failOnInvalidStrmUrl?: boolean;
		} & Pick<FFprobeOptions, 'maxWaitMs' | 'onWaitedOut' | 'signal'> = {}
	): Promise<MediaInfo | null> {
		try {
			const { allowStrmProbe = true, onStrmProbeFallback, failOnInvalidStrmUrl = false } = options;
			// Handle .strm files specially - they are streaming placeholders, not real video files
			const ext = filePath.toLowerCase().slice(filePath.lastIndexOf('.'));
			if (ext === '.strm') {
				if (!allowStrmProbe) {
					onStrmProbeFallback?.('STRM probing disabled');
					return this.getStrmMediaInfo();
				}
				const content = await readFile(filePath, 'utf8');
				const strmUrl = parseStrmUrl(content);
				if (!strmUrl) {
					if (failOnInvalidStrmUrl) {
						throw new Error('STRM file has no URL');
					}
					onStrmProbeFallback?.('STRM file has no URL');
					return this.getStrmMediaInfo();
				}

				let parsedUrl: URL;
				try {
					parsedUrl = new URL(strmUrl);
				} catch {
					if (failOnInvalidStrmUrl) {
						throw new Error('Invalid STRM URL');
					}
					onStrmProbeFallback?.('Invalid STRM URL');
					return this.getStrmMediaInfo();
				}

				if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
					if (failOnInvalidStrmUrl) {
						throw new Error(`Unsupported STRM URL protocol: ${parsedUrl.protocol}`);
					}
					onStrmProbeFallback?.(`Unsupported STRM URL protocol: ${parsedUrl.protocol}`);
					return this.getStrmMediaInfo();
				}

				// A .strm can be dropped into a watch folder by anyone with write
				// access to the download directory, and ffprobe will happily
				// connect to whatever it contains. Screen it against the same SSRF
				// policy as the proxy endpoints so an import cannot probe loopback,
				// RFC1918, or the cloud metadata endpoint - but trust the streaming
				// host this instance writes into .strm files itself, which is a LAN
				// or Docker address on every self-hosted deployment.
				const safety = await resolveAndValidateUrl(strmUrl, {
					trustedHosts: await getStrmProbeTrustedHosts()
				});
				if (!safety.safe) {
					const rejection = describeStrmTargetRejection(safety.reason);
					if (failOnInvalidStrmUrl) {
						throw new Error(`Unsafe STRM URL: ${rejection}`);
					}
					onStrmProbeFallback?.(`Unsafe STRM URL: ${rejection}`);
					return this.getStrmMediaInfo();
				}

				try {
					const output = await runFFprobe(strmUrl, {
						timeout: 8000,
						rwTimeoutMs: 8000,
						probeSize: 5_000_000,
						analyzeDuration: 5_000_000
					});

					if (!output) {
						onStrmProbeFallback?.('FFprobe returned no output');
						return this.getStrmMediaInfo();
					}

					return this.parseFFprobeOutput(output);
				} catch (error) {
					logger.debug(
						{
							filePath,
							error: error instanceof Error ? error.message : String(error)
						},
						'[MediaInfoService] STRM probe failed'
					);
					onStrmProbeFallback?.(
						error instanceof Error ? error.message : 'Unknown STRM probe error'
					);
					return this.getStrmMediaInfo();
				}
			}

			// Run ffprobe on the file
			const { maxWaitMs, onWaitedOut, signal } = options;
			let output = await runFFprobe(filePath, { maxWaitMs, onWaitedOut, signal });

			// If no video stream found, try extended analysis
			if (output && !getPrimaryVideoStream(output)) {
				logger.debug(
					{ filePath },
					'[MediaInfoService] No video stream in initial probe, trying extended analysis'
				);
				output = await runFFprobeExtended(filePath, { maxWaitMs, onWaitedOut, signal });
			}

			if (!output) {
				logger.error({ filePath }, '[MediaInfoService] FFprobe failed');
				return null;
			}

			return this.parseFFprobeOutput(output, filePath);
		} catch (error) {
			logger.error(
				{ err: error instanceof Error ? error : undefined, ...{ filePath } },
				'[MediaInfoService] Failed to extract info'
			);
			// Allow callers (e.g. reprobe task) to treat malformed .strm URLs as hard failures.
			if (options.failOnInvalidStrmUrl) {
				throw error instanceof Error ? error : new Error(String(error));
			}
			return null;
		}
	}

	/**
	 * Generate synthetic media info for .strm streaming files
	 * These are placeholders that point to HLS streams, not actual video files
	 */
	private getStrmMediaInfo(): MediaInfo {
		return {
			containerFormat: 'strm',
			videoCodec: 'HLS',
			videoProfile: 'Streaming',
			width: 1920,
			height: 1080,
			fps: 24,
			audioCodec: 'AAC',
			audioChannels: 2
		};
	}

	/**
	 * Parse FFprobe output into MediaInfo object
	 */
	private parseFFprobeOutput(output: FFprobeOutput, filePath?: string): MediaInfo {
		const videoStream = getPrimaryVideoStream(output);
		const audioStream = getPrimaryAudioStream(output);
		const audioStreams = getAudioStreams(output);
		const subtitleStreams = getSubtitleStreams(output);

		// Build media info object
		const mediaInfo: MediaInfo = {
			containerFormat: output.format.format_name || undefined
		};

		// Extract video info
		if (videoStream) {
			mediaInfo.videoCodec = getCodecDisplayName(videoStream.codec_name);
			mediaInfo.videoProfile = videoStream.profile || undefined;
			mediaInfo.videoBitrate = videoStream.bit_rate
				? parseInt(videoStream.bit_rate, 10)
				: undefined;
			mediaInfo.videoBitDepth = extractBitDepth(
				videoStream.pix_fmt,
				videoStream.bits_per_raw_sample
			);
			mediaInfo.width = videoStream.width || undefined;
			mediaInfo.height = videoStream.height || undefined;

			// Calculate FPS from frame rate
			mediaInfo.fps = parseFrameRate(videoStream.avg_frame_rate || videoStream.r_frame_rate);

			// Detect HDR format from color properties and side data
			mediaInfo.videoHdrFormat = detectHdrFormat(videoStream);
		}

		// Extract duration/runtime from format
		if (output.format.duration) {
			mediaInfo.runtime = Math.round(parseFloat(output.format.duration));
		}

		// Extract audio info from primary audio stream
		if (audioStream) {
			mediaInfo.audioCodec = getCodecDisplayName(audioStream.codec_name);
			mediaInfo.audioChannels = audioStream.channels || undefined;
			mediaInfo.audioBitrate = audioStream.bit_rate
				? parseInt(audioStream.bit_rate, 10)
				: undefined;
		}

		// Collect all audio languages
		if (audioStreams.length > 0) {
			mediaInfo.audioLanguages = audioStreams
				.map(getStreamLanguage)
				.filter((lang): lang is string => lang !== undefined);
		}

		// Extract subtitle languages
		if (subtitleStreams.length > 0) {
			mediaInfo.subtitleLanguages = subtitleStreams
				.map(getStreamLanguage)
				.filter((lang): lang is string => lang !== undefined);
		}

		// Per-track inventory for playback decisions. Only real local files get
		// one - `.strm` placeholders point at remote streams the player resolves
		// on its own and are never transcoded here.
		if (filePath && !filePath.toLowerCase().endsWith('.strm')) {
			mediaInfo.streams = buildStreamInventory(output, filePath);
			// Chapter markers are persisted for the same local files; an empty
			// array is meaningful ("probed, none") and stops on-demand reprobes.
			mediaInfo.chapters = parseChapters(output.chapters, mediaInfo.runtime);
		}

		return mediaInfo;
	}

	/**
	 * Get a human-readable resolution string from dimensions
	 */
	static getResolutionLabel(width?: number, height?: number): string {
		if (!height) return 'Unknown';

		// Width counts too: cropped widescreen encodes (1920x800, 3840x1608)
		// belong to the tier of their width, not one tier below.
		const tier = resolutionTier(width, height);
		if (tier === 2160) return '4K';
		if (tier) return `${tier}p`;
		return `${height}p`;
	}

	/**
	 * Get a human-readable audio channel layout string
	 */
	static getAudioChannelLabel(channels?: number): string {
		if (!channels) return 'Unknown';

		switch (channels) {
			case 1:
				return 'Mono';
			case 2:
				return 'Stereo';
			case 6:
				return '5.1';
			case 8:
				return '7.1';
			default:
				return `${channels}ch`;
		}
	}

	/**
	 * Format file size in human-readable format
	 */
	static formatFileSize(bytes?: number): string {
		if (!bytes) return 'Unknown';

		const units = ['B', 'KB', 'MB', 'GB', 'TB'];
		let size = bytes;
		let unitIndex = 0;

		while (size >= 1024 && unitIndex < units.length - 1) {
			size /= 1024;
			unitIndex++;
		}

		return `${size.toFixed(unitIndex === 0 ? 0 : 2)} ${units[unitIndex]}`;
	}

	/**
	 * Format runtime in human-readable format
	 */
	static formatRuntime(seconds?: number): string {
		if (!seconds) return 'Unknown';

		const hours = Math.floor(seconds / 3600);
		const minutes = Math.floor((seconds % 3600) / 60);

		if (hours > 0) {
			return `${hours}h ${minutes}m`;
		}
		return `${minutes}m`;
	}
}

export const mediaInfoService = MediaInfoService.getInstance();
