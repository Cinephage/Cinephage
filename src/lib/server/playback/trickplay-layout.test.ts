import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import {
	buildBaseTrickplayInfo,
	buildReadyTrickplayInfo,
	buildTrickplayExtractFfmpegArgs,
	buildTrickplayLayout,
	buildTrickplaySheetLayout,
	buildTrickplayTileFfmpegArgs,
	computeTileHeight,
	manifestMatchesSource,
	normalizeTileWidth,
	parseTrickplaySheetName,
	parseTrickplayTileIndex,
	trickplayFrameFileName,
	type TrickplayManifest
} from './trickplay-layout.js';

const settings = { trickplayEnabled: true, trickplayIntervalSec: 10, trickplayWidth: 320 };

describe('trickplay-layout', () => {
	it('computes an even tile height that preserves the video aspect ratio', () => {
		expect(computeTileHeight(320, 1920, 800)).toBe(134);
		expect(computeTileHeight(320, 1920, 1080)).toBe(180);
		expect(computeTileHeight(320)).toBe(180);
		expect(computeTileHeight(319, 1, 1)).toBe(320);
		expect(normalizeTileWidth(321)).toBe(322);
		expect(normalizeTileWidth(0)).toBe(320);
	});

	it('splits tiles into 10x10 sprite sheets with a partial last sheet', () => {
		expect(buildTrickplayLayout(1000, 10)).toEqual({
			columns: 10,
			rows: 10,
			tileCount: 100,
			sheets: [{ index: 0, firstTile: 0, tileCount: 100 }]
		});
		expect(buildTrickplayLayout(1000.1, 10)).toEqual({
			columns: 10,
			rows: 10,
			tileCount: 101,
			sheets: [
				{ index: 0, firstTile: 0, tileCount: 100 },
				{ index: 1, firstTile: 100, tileCount: 1 }
			]
		});
		expect(buildTrickplayLayout(0, 10).sheets).toEqual([]);
		expect(buildTrickplayLayout(25, 10).tileCount).toBe(3);
	});

	it('lays out sheets from the exact sampled tile count', () => {
		expect(buildTrickplaySheetLayout(700)).toEqual({
			columns: 10,
			rows: 10,
			tileCount: 700,
			sheets: Array.from({ length: 7 }, (_, index) => ({
				index,
				firstTile: index * 100,
				tileCount: 100
			}))
		});
		expect(buildTrickplaySheetLayout(668).sheets.at(-1)).toEqual({
			index: 6,
			firstTile: 600,
			tileCount: 68
		});
		expect(buildTrickplaySheetLayout(0)).toEqual({
			columns: 10,
			rows: 10,
			tileCount: 0,
			sheets: []
		});
	});

	it('builds the ffmpeg sampling and tiling commands', () => {
		const extract = buildTrickplayExtractFfmpegArgs({
			sourcePath: '/movies/Film.mkv',
			tilesDir: '/cache/tiles',
			videoStreamIndex: 2,
			intervalSec: 10,
			tileWidth: 320,
			tileHeight: 180
		});
		expect(extract).toEqual([
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			'-skip_frame:v',
			'nokey',
			'-i',
			'/movies/Film.mkv',
			'-map',
			'0:2',
			'-an',
			'-sn',
			'-dn',
			'-vf',
			'fps=1/10,scale=320:180:flags=bicubic',
			'-q:v',
			'2',
			'-start_number',
			'0',
			join('/cache/tiles', 'tile_%05d.jpg')
		]);

		const tile = buildTrickplayTileFfmpegArgs({
			tilesDir: '/cache/tiles',
			outDir: '/cache/trickplay/movie/m1',
			sheetCount: 7
		});
		expect(tile).toEqual([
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
			join('/cache/tiles', 'tile_%05d.jpg'),
			'-vf',
			'tile=10x10',
			'-q:v',
			'5',
			'-frames:v',
			'7',
			'-start_number',
			'0',
			join('/cache/trickplay/movie/m1', 'sprite_%03d.jpg')
		]);
	});

	it('recognizes sprite sheet file names and rejects traversal', () => {
		expect(parseTrickplaySheetName('sprite_000.jpg')).toBe(0);
		expect(parseTrickplaySheetName(trickplayFrameFileName(12))).toBe(12);
		expect(parseTrickplaySheetName('../sprite_000.jpg')).toBeNull();
		expect(parseTrickplaySheetName('sprite_1000.jpg')).toBeNull();
		expect(parseTrickplayTileIndex('tile_00042.jpg')).toBe(42);
		expect(parseTrickplayTileIndex('sprite_00042.jpg')).toBeNull();
		expect(parseTrickplayTileIndex('../tile_00042.jpg')).toBeNull();
	});

	it('matches a manifest only when source, layout settings and version agree', () => {
		const manifest: TrickplayManifest = {
			version: 1,
			kind: 'movie',
			fileId: 'file-1',
			sourceKey: '100:200',
			intervalSec: 10,
			tileWidth: 320,
			tileHeight: 180,
			columns: 10,
			rows: 10,
			tileCount: 3,
			durationSec: 25,
			sheets: [{ index: 0, firstTile: 0, tileCount: 3, file: 'sprite_000.jpg' }],
			generatedAt: '2026-01-01T00:00:00.000Z'
		};
		const base = {
			kind: 'movie' as const,
			fileId: 'file-1',
			sourceKey: '100:200',
			intervalSec: 10,
			tileWidth: 320
		};
		expect(manifestMatchesSource(manifest, base)).toBe(true);
		expect(manifestMatchesSource(manifest, { ...base, tileHeight: 180 })).toBe(true);
		expect(manifestMatchesSource(manifest, { ...base, sourceKey: '100:201' })).toBe(false);
		expect(manifestMatchesSource(manifest, { ...base, intervalSec: 15 })).toBe(false);
		expect(manifestMatchesSource(manifest, { ...base, tileHeight: 134 })).toBe(false);
	});

	it('shapes pending and ready responses with sheet URLs', () => {
		const pending = buildBaseTrickplayInfo('pending', settings, 25, 1920, 1080);
		expect(pending).toMatchObject({
			available: false,
			state: 'pending',
			intervalSec: 10,
			tileWidth: 320,
			tileHeight: 180,
			tileCount: 3,
			sheets: [],
			retryAfterSec: 2
		});
		const disabled = buildBaseTrickplayInfo('disabled', settings, 25);
		expect(disabled).not.toHaveProperty('retryAfterSec');

		const ready = buildReadyTrickplayInfo({
			version: 1,
			kind: 'movie',
			fileId: 'file-1',
			sourceKey: '100:200',
			intervalSec: 10,
			tileWidth: 320,
			tileHeight: 180,
			columns: 10,
			rows: 10,
			tileCount: 3,
			durationSec: 25,
			sheets: [{ index: 0, firstTile: 0, tileCount: 3, file: 'sprite_000.jpg' }],
			generatedAt: '2026-01-01T00:00:00.000Z'
		});
		expect(ready).toMatchObject({ available: true, state: 'ready', tileCount: 3 });
		expect(ready.sheets).toEqual([
			{
				index: 0,
				url: '/api/playback/trickplay/movie/file-1/sprite_000.jpg',
				firstTile: 0,
				tileCount: 3
			}
		]);
	});
});
