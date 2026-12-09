import { describe, expect, it } from 'vitest';

import {
	decodeSpuPixels,
	decodeVobsub,
	parseHexDump,
	parseIdxHeight,
	parseIdxPalette
} from './vobsub.js';

/**
 * A 4x2 picture: row 0 is four pixels of colour slot 1, row 1 is two of
 * slot 1 then two of slot 0. Slot 1 is palette entry 1 (white), opaque.
 * It shows at once and goes away 90 date units (1024 ms) later.
 */
function sampleSpu(): Uint8Array {
	const pixels = [0x11, 0x98];
	const first = [
		0x00,
		0x00, // date
		0x00,
		30, // next sequence
		0x03,
		0x00,
		0x10, // colours: slot 1 -> palette 1
		0x04,
		0x00,
		0xf0, // alpha: slot 1 opaque
		0x05,
		0x00,
		0x00,
		0x03,
		0x00,
		0x00,
		0x01, // area 0..3 x 0..1
		0x06,
		0x00,
		0x04,
		0x00,
		0x05, // field offsets
		0x01, // start
		0xff
	];
	const second = [0x00, 90, 0x00, 30, 0x02, 0xff];
	const body = [...pixels, ...first, ...second];
	const size = 4 + body.length;
	return new Uint8Array([size >> 8, size & 0xff, 0x00, 0x06, ...body]);
}

const PALETTE = 'size: 720x480\npalette: 000000, f0f0f0, cccccc, 999999\n';

describe('parseHexDump', () => {
	it('reads the bytes of an ffprobe hex dump', () => {
		const dump = '\n00000000: 07ff 07e1 00  ......\n00000010: c2b0                  ..\n';

		expect(Array.from(parseHexDump(dump))).toEqual([0x07, 0xff, 0x07, 0xe1, 0x00, 0xc2, 0xb0]);
	});
});

describe('parseIdxPalette', () => {
	it('reads the palette luma and the frame height', () => {
		const luma = parseIdxPalette(PALETTE);

		expect(luma.slice(0, 4)).toEqual([0, 240, 204, 153]);
		expect(luma).toHaveLength(16);
		expect(parseIdxHeight(PALETTE)).toBe(480);
	});
});

describe('decodeSpuPixels', () => {
	it('expands the interlaced run-length fields', () => {
		expect(Array.from(decodeSpuPixels(sampleSpu(), 4, 2, [4, 5]))).toEqual([
			1, 1, 1, 1, 1, 1, 0, 0
		]);
	});
});

describe('decodeVobsub', () => {
	it('turns packets into timed cues with ink bitmaps', () => {
		const cues = decodeVobsub(
			[{ ptsMs: 5_000, durationMs: null, data: sampleSpu() }],
			parseIdxPalette(PALETTE),
			480
		);

		expect(cues).toHaveLength(1);
		expect(cues[0].startMs).toBe(5_000);
		expect(cues[0].endMs).toBe(6_024);
		expect(cues[0].y).toBe(0);
		expect(cues[0].frameHeight).toBe(480);
		expect(Array.from(cues[0].bitmap.ink)).toEqual([1, 1, 1, 1, 1, 1, 0, 0]);
	});

	it('drops a picture whose only colour is dark or transparent', () => {
		const dark = 'palette: 000000, 101010\n';

		expect(
			decodeVobsub([{ ptsMs: 0, durationMs: null, data: sampleSpu() }], parseIdxPalette(dark), null)
		).toEqual([]);
	});

	it('ends a cue at the next one when the stop is later', () => {
		const cues = decodeVobsub(
			[
				{ ptsMs: 1_000, durationMs: null, data: sampleSpu() },
				{ ptsMs: 1_500, durationMs: null, data: sampleSpu() }
			],
			parseIdxPalette(PALETTE),
			480
		);

		expect(cues.map((c) => [c.startMs, c.endMs])).toEqual([
			[1_000, 1_500],
			[1_500, 2_524]
		]);
	});
});
