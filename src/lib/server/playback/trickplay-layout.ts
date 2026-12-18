/**
 * Pure trickplay (scrub preview) planning: sprite layout, ffmpeg argv,
 * manifest matching and API response shaping. No filesystem or process I/O
 * here, so the grid math and command line can be pinned by unit tests.
 */

import { join } from 'node:path';
import type { TrickplayInfo, TrickplaySheet, TrickplayState } from '#lib/types/playback.js';

export const TRICKPLAY_COLUMNS = 10;
export const TRICKPLAY_ROWS = 10;
export const TRICKPLAY_TILES_PER_SHEET = TRICKPLAY_COLUMNS * TRICKPLAY_ROWS;
export const TRICKPLAY_MANIFEST_VERSION = 1;
export const TRICKPLAY_RETRY_AFTER_SEC = 2;
export const TRICKPLAY_SHEET_PATTERN = /^sprite_(\d{3})\.jpg$/;
/** Intermediate per-frame tiles written by the sampling pass before tiling. */
export const TRICKPLAY_TILE_PATTERN = /^tile_(\d{5})\.jpg$/;

export interface TrickplayLayoutSettings {
	trickplayEnabled: boolean;
	trickplayIntervalSec: number;
	trickplayWidth: number;
}

export interface TrickplaySheetPlan {
	index: number;
	firstTile: number;
	tileCount: number;
}

export interface TrickplayLayout {
	columns: number;
	rows: number;
	tileCount: number;
	sheets: TrickplaySheetPlan[];
}

export interface TrickplayManifestSheet extends TrickplaySheetPlan {
	file: string;
}

/** On-disk manifest next to the sprite sheets; also serves as the ready cache marker. */
export interface TrickplayManifest {
	version: number;
	kind: 'movie' | 'episode';
	fileId: string;
	sourceKey: string;
	intervalSec: number;
	tileWidth: number;
	tileHeight: number;
	columns: number;
	rows: number;
	tileCount: number;
	durationSec: number;
	sheets: TrickplayManifestSheet[];
	generatedAt: string;
}

export interface TrickplaySourceKeyInput {
	kind: 'movie' | 'episode';
	fileId: string;
	sourceKey: string;
	intervalSec: number;
	tileWidth: number;
	/** Absent when only cache identity is checked without probing video dimensions. */
	tileHeight?: number;
}

/** Even width because JPEG/YUV dimensions and the scale filter pair best at even values. */
export function normalizeTileWidth(width: number): number {
	if (!Number.isFinite(width) || width <= 0) return 320;
	const rounded = Math.round(width / 2) * 2;
	return Math.max(2, rounded);
}

/** Preserve aspect ratio from the probed video dimensions; unknown dimensions assume 16:9. */
export function computeTileHeight(
	tileWidth: number,
	videoWidth?: number,
	videoHeight?: number
): number {
	const width = videoWidth && videoWidth > 0 ? videoWidth : 16;
	const height = videoHeight && videoHeight > 0 ? videoHeight : 9;
	const raw = Math.round((tileWidth * height) / width);
	return Math.max(2, Math.round(raw / 2) * 2);
}

/**
 * Plan sprite sheets for an exact known number of sampled tiles. Generation
 * uses the tile count ffmpeg actually produced; duration-derived counts are
 * only an estimate because keyframe-only sampling stops at the last keyframe.
 */
export function buildTrickplaySheetLayout(tileCount: number): TrickplayLayout {
	const columns = TRICKPLAY_COLUMNS;
	const rows = TRICKPLAY_ROWS;
	if (!Number.isFinite(tileCount) || tileCount <= 0) {
		return { columns, rows, tileCount: 0, sheets: [] };
	}
	const total = Math.max(1, Math.floor(tileCount));
	const sheets: TrickplaySheetPlan[] = [];
	for (
		let firstTile = 0, index = 0;
		firstTile < total;
		firstTile += TRICKPLAY_TILES_PER_SHEET, index += 1
	) {
		sheets.push({
			index,
			firstTile,
			tileCount: Math.min(TRICKPLAY_TILES_PER_SHEET, total - firstTile)
		});
	}
	return { columns, rows, tileCount: total, sheets };
}

/** Duration estimate used for pending/placeholder metadata before generation. */
export function buildTrickplayLayout(durationSec: number, intervalSec: number): TrickplayLayout {
	if (
		!Number.isFinite(durationSec) ||
		durationSec <= 0 ||
		!Number.isFinite(intervalSec) ||
		intervalSec <= 0
	) {
		return { columns: TRICKPLAY_COLUMNS, rows: TRICKPLAY_ROWS, tileCount: 0, sheets: [] };
	}
	return buildTrickplaySheetLayout(Math.ceil(durationSec / intervalSec));
}

export function trickplayFrameFileName(index: number): string {
	return `sprite_${String(index).padStart(3, '0')}.jpg`;
}

export function parseTrickplaySheetName(name: string): number | null {
	const match = TRICKPLAY_SHEET_PATTERN.exec(name);
	if (!match) return null;
	return Number.parseInt(match[1], 10);
}

export function parseTrickplayTileIndex(name: string): number | null {
	const match = TRICKPLAY_TILE_PATTERN.exec(name);
	if (!match) return null;
	return Number.parseInt(match[1], 10);
}

export interface TrickplayExtractFfmpegInput {
	sourcePath: string;
	/** Directory the numbered `tile_NNNNN.jpg` frames are written into. */
	tilesDir: string;
	videoStreamIndex?: number;
	intervalSec: number;
	tileWidth: number;
	tileHeight: number;
}

/**
 * Pass 1 ffmpeg argv: sample one frame per interval and scale it into a
 * numbered JPEG per tile. Only keyframes are decoded, so a full-length
 * sampling run takes seconds; the count is read from the files afterwards.
 */
export function buildTrickplayExtractFfmpegArgs(input: TrickplayExtractFfmpegInput): string[] {
	const videoFilter = [
		`fps=1/${input.intervalSec}`,
		`scale=${input.tileWidth}:${input.tileHeight}:flags=bicubic`
	].join(',');
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		'-y',
		'-skip_frame:v',
		'nokey',
		'-i',
		input.sourcePath,
		...(input.videoStreamIndex !== undefined ? ['-map', `0:${input.videoStreamIndex}`] : []),
		'-an',
		'-sn',
		'-dn',
		'-vf',
		videoFilter,
		'-q:v',
		'2',
		'-start_number',
		'0',
		join(input.tilesDir, 'tile_%05d.jpg')
	];
}

export interface TrickplayTileFfmpegInput {
	tilesDir: string;
	outDir: string;
	sheetCount: number;
}

/**
 * Pass 2 ffmpeg argv: pack the sampled tile JPEGs into 10x10 sprite sheets.
 * The tile filter flushes a partial final sheet at EOF.
 */
export function buildTrickplayTileFfmpegArgs(input: TrickplayTileFfmpegInput): string[] {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		'-y',
		'-framerate',
		'1',
		'-start_number',
		'0',
		'-i',
		join(input.tilesDir, 'tile_%05d.jpg'),
		'-vf',
		`tile=${TRICKPLAY_COLUMNS}x${TRICKPLAY_ROWS}`,
		'-q:v',
		'5',
		'-frames:v',
		String(Math.max(1, input.sheetCount)),
		'-start_number',
		'0',
		join(input.outDir, 'sprite_%03d.jpg')
	];
}

export function manifestMatchesSource(
	manifest: TrickplayManifest,
	expected: TrickplaySourceKeyInput
): boolean {
	return (
		manifest.version === TRICKPLAY_MANIFEST_VERSION &&
		manifest.kind === expected.kind &&
		manifest.fileId === expected.fileId &&
		manifest.sourceKey === expected.sourceKey &&
		manifest.intervalSec === expected.intervalSec &&
		manifest.tileWidth === expected.tileWidth &&
		(expected.tileHeight === undefined || manifest.tileHeight === expected.tileHeight)
	);
}

export function trickplaySheetUrl(kind: 'movie' | 'episode', fileId: string, file: string): string {
	return `/api/playback/trickplay/${encodeURIComponent(kind)}/${encodeURIComponent(fileId)}/${encodeURIComponent(file)}`;
}

/** Response shape for states before/without a manifest (pending, disabled, unavailable). */
export function buildBaseTrickplayInfo(
	state: Exclude<TrickplayState, 'ready'>,
	settings: TrickplayLayoutSettings,
	durationSec: number | null,
	videoWidth?: number,
	videoHeight?: number
): TrickplayInfo {
	const tileWidth = normalizeTileWidth(settings.trickplayWidth);
	const tileHeight = computeTileHeight(tileWidth, videoWidth, videoHeight);
	const layout =
		durationSec !== null && durationSec > 0
			? buildTrickplayLayout(durationSec, settings.trickplayIntervalSec)
			: { columns: TRICKPLAY_COLUMNS, rows: TRICKPLAY_ROWS, tileCount: 0, sheets: [] };
	const info: TrickplayInfo = {
		available: false,
		state,
		intervalSec: settings.trickplayIntervalSec,
		tileWidth,
		tileHeight,
		columns: layout.columns,
		rows: layout.rows,
		tileCount: layout.tileCount,
		durationSec: durationSec ?? null,
		sheets: []
	};
	if (state === 'pending') info.retryAfterSec = TRICKPLAY_RETRY_AFTER_SEC;
	return info;
}

export function buildReadyTrickplayInfo(manifest: TrickplayManifest): TrickplayInfo {
	const sheets: TrickplaySheet[] = manifest.sheets.map((sheet) => ({
		index: sheet.index,
		url: trickplaySheetUrl(manifest.kind, manifest.fileId, sheet.file),
		firstTile: sheet.firstTile,
		tileCount: sheet.tileCount
	}));
	return {
		available: true,
		state: 'ready',
		intervalSec: manifest.intervalSec,
		tileWidth: manifest.tileWidth,
		tileHeight: manifest.tileHeight,
		columns: manifest.columns,
		rows: manifest.rows,
		tileCount: manifest.tileCount,
		durationSec: manifest.durationSec,
		sheets
	};
}
