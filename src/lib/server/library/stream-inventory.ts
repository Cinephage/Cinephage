/**
 * Stream facts derived from ffprobe output.
 *
 * `MediaInfoService` persists a summary plus this per-track inventory as
 * `mediaInfo.streams` so playback decisions can reason about every audio and
 * subtitle track (index, codec, channels, language, default/forced) without
 * re-probing the file. The display-name and bit-depth helpers live here and
 * are reused by the summary builder; nothing in this module does I/O.
 */

import {
	getDolbyVisionProfile,
	getPrimaryVideoStream,
	hasDolbyVisionSideData,
	hasHDR10MasteringMetadata,
	hasHDR10PlusSideData,
	parseFrameRate,
	type FFprobeOutput,
	type FFprobeStream
} from './ffprobe.js';
import type {
	AudioStreamFacts,
	MediaChapter,
	MediaContainer,
	StreamInventory,
	SubtitleStreamFacts,
	VideoStreamFacts
} from '#lib/types/playback.js';

/**
 * HDR format detection based on color primaries and transfer characteristics
 * Following Radarr/Sonarr patterns
 */
const HDR_DETECTION = {
	// BT.2020 color primaries indicate HDR-capable content
	hdrColorPrimaries: ['bt2020', 'bt2020nc', 'bt2020c'],
	// Transfer functions that indicate specific HDR formats
	hlgTransfer: ['arib-std-b67'],
	pqTransfer: ['smpte2084', 'smpte-st-2084', 'smpte st 2084']
} as const;

/**
 * Extract language code from stream tags
 */
export function getStreamLanguage(stream: FFprobeStream): string | undefined {
	const tags = stream.tags || {};
	return tags.language || tags.LANGUAGE || undefined;
}

/**
 * Detect HDR format from video stream properties and side data
 * Enhanced detection using ffprobe side_data_list for accurate HDR10+/DV detection
 */
export function detectHdrFormat(stream: FFprobeStream): string | undefined {
	const primaries = stream.color_primaries?.toLowerCase() || '';
	const transfer = stream.color_transfer?.toLowerCase() || '';
	const codec = stream.codec_name?.toLowerCase() || '';
	const profile = stream.profile?.toLowerCase() || '';

	// Check for Dolby Vision via side data (most reliable)
	if (hasDolbyVisionSideData(stream)) {
		const dvProfile = getDolbyVisionProfile(stream);

		// DV profile determines compatibility layer
		// Profile 5: DV with no base layer (DV only)
		// Profile 7: DV with HDR10 base layer
		// Profile 8: DV with SDR/HDR10/HLG base layer
		if (dvProfile === 7 || dvProfile === 8) {
			// Check for HDR10+ compatibility
			if (hasHDR10PlusSideData(stream)) {
				return 'Dolby Vision HDR10+';
			}
			return 'Dolby Vision HDR10';
		}
		if (dvProfile === 4) {
			return 'Dolby Vision HLG';
		}
		if (dvProfile === 2 || dvProfile === 3) {
			return 'Dolby Vision SDR';
		}
		return 'Dolby Vision';
	}

	// Check for Dolby Vision via codec name (fallback)
	const dvCodecPatterns = ['dvhe', 'dvh1', 'dva1', 'dvav'];
	for (const pattern of dvCodecPatterns) {
		if (codec.includes(pattern) || profile.includes(pattern)) {
			return 'Dolby Vision';
		}
	}

	// Check if content uses BT.2020 color space (required for HDR)
	const isBt2020 = HDR_DETECTION.hdrColorPrimaries.some((p) => primaries.includes(p));
	if (!isBt2020) {
		return undefined; // Not HDR
	}

	// Detect specific HDR format based on transfer function
	if (HDR_DETECTION.hlgTransfer.some((t) => transfer.includes(t))) {
		return 'HLG';
	}

	if (HDR_DETECTION.pqTransfer.some((t) => transfer.includes(t))) {
		// Check for HDR10+ dynamic metadata
		if (hasHDR10PlusSideData(stream)) {
			return 'HDR10+';
		}

		// Check for HDR10 static metadata (mastering display/content light level)
		if (hasHDR10MasteringMetadata(stream)) {
			return 'HDR10';
		}

		// PQ transfer without metadata = generic PQ10
		return 'PQ10';
	}

	// BT.2020 without specific transfer = generic HDR
	return 'HDR';
}

/**
 * Extract bit depth from pixel format string
 */
export function extractBitDepth(
	pixelFormat?: string,
	bitsPerRawSample?: string
): number | undefined {
	// Use bits_per_raw_sample if available
	if (bitsPerRawSample) {
		const bits = parseInt(bitsPerRawSample, 10);
		if (!isNaN(bits) && bits > 0) {
			return bits;
		}
	}

	if (!pixelFormat) return undefined;

	const fmt = pixelFormat.toLowerCase();

	// 10-bit formats
	if (
		fmt.includes('10le') ||
		fmt.includes('10be') ||
		fmt.includes('p010') ||
		fmt.includes('yuv420p10') ||
		fmt.includes('yuv422p10') ||
		fmt.includes('yuv444p10')
	) {
		return 10;
	}

	// 12-bit formats
	if (
		fmt.includes('12le') ||
		fmt.includes('12be') ||
		fmt.includes('yuv420p12') ||
		fmt.includes('yuv422p12') ||
		fmt.includes('yuv444p12')
	) {
		return 12;
	}

	// 8-bit formats (common default)
	if (
		fmt === 'yuv420p' ||
		fmt === 'yuv422p' ||
		fmt === 'yuv444p' ||
		fmt.includes('nv12') ||
		fmt.includes('nv21')
	) {
		return 8;
	}

	return undefined;
}

/**
 * Map ffprobe codec names to friendly names (stored in the media-info summary)
 */
export function getCodecDisplayName(codecName?: string): string | undefined {
	if (!codecName) return undefined;

	const name = codecName.toLowerCase();

	// Video codecs
	const videoCodecMap: Record<string, string> = {
		h264: 'H.264',
		avc: 'H.264',
		hevc: 'HEVC',
		h265: 'HEVC',
		vp8: 'VP8',
		vp9: 'VP9',
		av1: 'AV1',
		mpeg1video: 'MPEG-1',
		mpeg2video: 'MPEG-2',
		mpeg4: 'MPEG-4',
		xvid: 'Xvid',
		divx: 'DivX',
		wmv3: 'WMV3',
		vc1: 'VC-1',
		theora: 'Theora',
		// DV profiles
		dvhe: 'HEVC (Dolby Vision)',
		dvh1: 'HEVC (Dolby Vision)',
		dva1: 'AV1 (Dolby Vision)',
		dvav: 'AVC (Dolby Vision)'
	};

	// Audio codecs
	const audioCodecMap: Record<string, string> = {
		aac: 'AAC',
		ac3: 'DD',
		eac3: 'DD+',
		truehd: 'TrueHD',
		dts: 'DTS',
		'dts-hd': 'DTS-HD',
		dtshd: 'DTS-HD',
		flac: 'FLAC',
		mp3: 'MP3',
		opus: 'Opus',
		vorbis: 'Vorbis',
		pcm_s16le: 'PCM',
		pcm_s24le: 'PCM',
		pcm_s32le: 'PCM',
		alac: 'ALAC',
		wmav2: 'WMA'
	};

	return videoCodecMap[name] || audioCodecMap[name] || codecName.toUpperCase();
}

/** Inverse of `getCodecDisplayName` for facts read back from legacy summaries. */
const DISPLAY_NAME_TO_CODEC: Record<string, string> = {
	'h.264': 'h264',
	h264: 'h264',
	hevc: 'hevc',
	'hevc (dolby vision)': 'hevc',
	av1: 'av1',
	'av1 (dolby vision)': 'av1',
	vp8: 'vp8',
	vp9: 'vp9',
	'mpeg-1': 'mpeg1video',
	'mpeg-2': 'mpeg2video',
	'mpeg-4': 'mpeg4',
	'vc-1': 'vc1',
	aac: 'aac',
	ac3: 'ac3',
	'ac-3': 'ac3',
	dd: 'ac3',
	eac3: 'eac3',
	'e-ac3': 'eac3',
	'eac-3': 'eac3',
	'dd+': 'eac3',
	truehd: 'truehd',
	dts: 'dts',
	'dts-hd': 'dts',
	flac: 'flac',
	mp3: 'mp3',
	opus: 'opus',
	vorbis: 'vorbis',
	pcm: 'pcm_s16le',
	alac: 'alac',
	wma: 'wmav2'
};

export function canonicalCodecFromDisplay(display?: string): string | undefined {
	if (!display) return undefined;
	const key = display.toLowerCase().trim();
	return DISPLAY_NAME_TO_CODEC[key] ?? key;
}

const CONTAINER_EXTENSIONS: Record<string, MediaContainer> = {
	mkv: 'mkv',
	webm: 'webm',
	mp4: 'mp4',
	m4v: 'mp4',
	mov: 'mp4',
	ts: 'ts',
	m2ts: 'ts',
	mts: 'ts',
	avi: 'avi',
	mpg: 'mpeg',
	mpeg: 'mpeg'
};

/** Canonical container from the file extension, falling back to ffprobe format_name. */
export function canonicalContainer(formatName?: string, filePath?: string): MediaContainer {
	if (filePath) {
		const ext = filePath.toLowerCase().split('.').pop() || '';
		const byExt = CONTAINER_EXTENSIONS[ext];
		if (byExt) return byExt;
	}
	const names = (formatName || '')
		.toLowerCase()
		.split(',')
		.map((s) => s.trim());
	if (names.includes('mpegts')) return 'ts';
	if (names.includes('avi')) return 'avi';
	if (names.includes('matroska') || names.includes('webm')) return 'mkv';
	if (names.includes('mp4') || names.includes('mov')) return 'mp4';
	if (names.some((n) => n.startsWith('mpeg'))) return 'mpeg';
	return 'other';
}

function parseBitRate(value?: string): number | undefined {
	if (!value) return undefined;
	const parsed = parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseFloatValue(value?: string): number | undefined {
	if (!value) return undefined;
	const parsed = parseFloat(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function isFlagged(value: number | undefined): boolean {
	return value === 1;
}

function toAudioFacts(stream: FFprobeStream): AudioStreamFacts {
	return {
		index: stream.index,
		codec: (stream.codec_name || 'unknown').toLowerCase(),
		profile: stream.profile || undefined,
		channels: stream.channels,
		channelLayout: stream.channel_layout || undefined,
		sampleRate: parseBitRate(stream.sample_rate),
		bitrate: parseBitRate(stream.bit_rate),
		language: getStreamLanguage(stream),
		title: stream.tags?.title || undefined,
		default: isFlagged(stream.disposition?.default),
		forced: isFlagged(stream.disposition?.forced)
	};
}

function toSubtitleFacts(stream: FFprobeStream): SubtitleStreamFacts {
	return {
		index: stream.index,
		codec: (stream.codec_name || 'unknown').toLowerCase(),
		language: getStreamLanguage(stream),
		title: stream.tags?.title || undefined,
		default: isFlagged(stream.disposition?.default),
		forced: isFlagged(stream.disposition?.forced),
		hearingImpaired: isFlagged(stream.disposition?.hearing_impaired) || undefined,
		commentary: isFlagged(stream.disposition?.comment) || undefined
	};
}

/**
 * Build the normalized per-track inventory from one ffprobe run.
 * Cover art (`attached_pic`) is skipped when choosing the primary video stream.
 */
export function buildStreamInventory(output: FFprobeOutput, filePath?: string): StreamInventory {
	const videoStream =
		output.streams.find(
			(s) => s.codec_type === 'video' && !isFlagged(s.disposition?.attached_pic)
		) ?? getPrimaryVideoStream(output);

	let video: VideoStreamFacts | null = null;
	if (videoStream) {
		video = {
			index: videoStream.index,
			codec: (videoStream.codec_name || 'unknown').toLowerCase(),
			profile: videoStream.profile || undefined,
			level: videoStream.level,
			bitDepth: extractBitDepth(videoStream.pix_fmt, videoStream.bits_per_raw_sample),
			width: videoStream.width || undefined,
			height: videoStream.height || undefined,
			fps: parseFrameRate(videoStream.avg_frame_rate || videoStream.r_frame_rate),
			bitrate: parseBitRate(videoStream.bit_rate),
			pixFmt: videoStream.pix_fmt || undefined,
			hdr: detectHdrFormat(videoStream),
			dolbyVisionProfile: getDolbyVisionProfile(videoStream),
			colorTransfer: videoStream.color_transfer || undefined,
			colorPrimaries: videoStream.color_primaries || undefined
		};
	}

	return {
		container: canonicalContainer(output.format.format_name, filePath),
		durationSec: parseFloatValue(output.format.duration),
		bitrate: parseBitRate(output.format.bit_rate),
		video,
		audio: output.streams.filter((s) => s.codec_type === 'audio').map(toAudioFacts),
		subtitle: output.streams.filter((s) => s.codec_type === 'subtitle').map(toSubtitleFacts)
	};
}

/** Structural slice of the persisted media-info JSON needed by the legacy adapter. */
export interface MediaInfoSummaryLike {
	containerFormat?: string;
	videoCodec?: string;
	videoProfile?: string;
	videoBitrate?: number;
	videoBitDepth?: number;
	videoHdrFormat?: string;
	width?: number;
	height?: number;
	fps?: number;
	runtime?: number;
	audioCodec?: string;
	audioChannels?: number;
	audioBitrate?: number;
	audioLanguages?: string[];
	subtitleLanguages?: string[];
	streams?: StreamInventory;
	/** Container chapter markers persisted at probe time (local files only). */
	chapters?: MediaChapter[];
}

/**
 * Inventory for any file row: the persisted per-track inventory when present,
 * otherwise an approximate one built from the legacy summary (first audio
 * track only, no subtitle tracks). Lets callers work before the backfill has
 * run without pretending the result is complete.
 */
export function inventoryFromMediaInfo(
	mediaInfo: MediaInfoSummaryLike | null | undefined
): StreamInventory {
	if (mediaInfo?.streams) {
		return mediaInfo.streams;
	}

	const summary = mediaInfo ?? {};
	const videoCodec = canonicalCodecFromDisplay(summary.videoCodec);
	const audioCodec = canonicalCodecFromDisplay(summary.audioCodec);

	return {
		container: canonicalContainer(summary.containerFormat),
		durationSec: summary.runtime,
		bitrate: summary.videoBitrate ?? summary.audioBitrate,
		video: videoCodec
			? {
					index: 0,
					codec: videoCodec,
					profile: summary.videoProfile,
					bitDepth: summary.videoBitDepth,
					width: summary.width,
					height: summary.height,
					fps: summary.fps,
					bitrate: summary.videoBitrate,
					hdr: summary.videoHdrFormat
				}
			: null,
		audio: audioCodec
			? [
					{
						index: 0,
						codec: audioCodec,
						channels: summary.audioChannels,
						bitrate: summary.audioBitrate,
						language: summary.audioLanguages?.[0],
						default: true,
						forced: false
					}
				]
			: [],
		subtitle: [],
		approximate: true
	};
}
