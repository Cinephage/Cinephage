/**
 * Field-extraction helpers for deriving display fields from the `quality` and `mediaInfo`
 * JSON blobs on `movieFiles` and `episodeFiles`. Extracted from the media explorer
 * page server load (Phase 2) so the ReconciliationService can reuse them.
 */

import { dimensionsToResolutionLabel, normalizeResolutionLabel } from '#lib/utils/resolution.js';

type QualityBlob = { resolution?: string; codec?: string; hdr?: string } | null | undefined;
type MediaInfoBlob =
	| {
			width?: number;
			height?: number;
			videoCodec?: string;
			videoHdrFormat?: string;
			audioCodec?: string;
			containerFormat?: string;
	  }
	| null
	| undefined;

/**
 * Dashboard resolution label from probed dimensions. Width is considered as
 * well as height so cropped widescreen encodes (1920x800, 3840x1608) keep
 * their tier instead of dropping one.
 */
export function heightToResolution(
	height: number | null | undefined,
	width?: number | null
): string | null {
	return dimensionsToResolutionLabel(width, height);
}

/**
 * Resolution label for a stored file: the parsed `quality.resolution` when it
 * is known, otherwise the probed dimensions. Parsed values are normalized to
 * the same label set (`2160p` -> `4K`) so both sources share chart buckets
 * and filter values.
 */
export function extractResolution(quality: QualityBlob, mediaInfo: MediaInfoBlob): string | null {
	const stored = normalizeResolutionLabel(quality?.resolution);
	if (stored) return stored;
	return heightToResolution(mediaInfo?.height, mediaInfo?.width);
}

export function extractVideoCodec(quality: QualityBlob, mediaInfo: MediaInfoBlob): string | null {
	if (quality?.codec) return quality.codec.toUpperCase();
	if (mediaInfo?.videoCodec) return mediaInfo.videoCodec.toUpperCase();
	return null;
}

export function extractHdrFormat(quality: QualityBlob, mediaInfo: MediaInfoBlob): string | null {
	if (quality?.hdr) return quality.hdr;
	if (mediaInfo?.videoHdrFormat) return mediaInfo.videoHdrFormat;
	return null;
}

/**
 * HDR/SDR classification shared by the dashboard chart and the Media Explorer
 * filter: the HDR format when one is known, `SDR` only when the file was
 * actually probed (video dimensions or codec on record) and reported no HDR,
 * and null when there is no probe data to tell either way.
 */
export function classifyHdr(quality: QualityBlob, mediaInfo: MediaInfoBlob): string | null {
	const hdr = extractHdrFormat(quality, mediaInfo);
	if (hdr && !/^(sdr|none|unknown)$/i.test(hdr)) return hdr;
	if (hdr && /^sdr$/i.test(hdr)) return 'SDR';
	const probed = Boolean(mediaInfo?.height || mediaInfo?.width || mediaInfo?.videoCodec);
	return probed ? 'SDR' : null;
}

export function extractAudioCodec(mediaInfo: MediaInfoBlob): string | null {
	if (mediaInfo?.audioCodec) return mediaInfo.audioCodec.toUpperCase();
	return null;
}

export function extractContainer(mediaInfo: MediaInfoBlob): string | null {
	if (mediaInfo?.containerFormat) return mediaInfo.containerFormat.toUpperCase();
	return null;
}

/**
 * Build the logical key used to dedupe storage_items rows.
 * Movies have null season/episode; the unique index uses COALESCE(-1) to handle NULLs.
 *
 * Movies match on tmdbId alone: stray season/episode metadata (e.g. a Jellyfin
 * movie carrying IndexNumber=1/ParentIndexNumber=1) is ignored so a single movie
 * can't split into multiple storage_items rows. Top-level containers (series/season)
 * are treated the same way.
 */
export function logicalKey(
	itemType: 'movie' | 'episode' | 'series' | 'season',
	tmdbId: number | null,
	seasonNumber: number | null,
	episodeNumber: number | null
): string {
	if (itemType === 'movie' || itemType === 'series' || itemType === 'season') {
		return `${itemType}:${tmdbId ?? 'none'}:-1:-1`;
	}
	return `${itemType}:${tmdbId ?? 'none'}:${seasonNumber ?? -1}:${episodeNumber ?? -1}`;
}
