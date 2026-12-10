import { describe, expect, it } from 'vitest';

import { bitmapToPgm, decodeObjectRle, decodePgs } from './pgs.js';

const PCS = 0x16;
const PDS = 0x14;
const ODS = 0x15;
const END = 0x80;

function segment(ms: number, type: number, payload: number[]): number[] {
	const pts = Math.round(ms * 90);
	return [
		0x50,
		0x47,
		(pts >>> 24) & 0xff,
		(pts >>> 16) & 0xff,
		(pts >>> 8) & 0xff,
		pts & 0xff,
		0,
		0,
		0,
		0,
		type,
		(payload.length >> 8) & 0xff,
		payload.length & 0xff,
		...payload
	];
}

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];

function pcs(
	objects: Array<{ id: number; x: number; y: number; crop?: { width: number; height: number } }>,
	opts: { epoch?: boolean; paletteOnly?: boolean } = {}
) {
	return [
		...u16(1920),
		...u16(1080),
		0x10,
		...u16(1),
		opts.epoch ? 0x80 : 0x00,
		opts.paletteOnly ? 0x80 : 0x00,
		0,
		objects.length,
		...objects.flatMap((o) => [
			...u16(o.id),
			0,
			o.crop ? 0x40 : 0,
			...u16(o.x),
			...u16(o.y),
			...(o.crop ? [...u16(0), ...u16(0), ...u16(o.crop.width), ...u16(o.crop.height)] : [])
		])
	];
}

/** Palette 0: index 1 bright and opaque (glyph), index 2 dark and opaque (outline). */
const palette = [0, 0, 1, 235, 128, 128, 255, 2, 16, 128, 128, 255];

/** A 4x2 object: row 0 = glyph x2, outline x2; row 1 = transparent x4. */
function ods(id: number): number[] {
	const rle = [1, 1, 2, 2, 0, 0, 0, 4, 0, 0];
	return [...u16(id), 0, 0x80 | 0x40, 0, 0, rle.length + 4, ...u16(4), ...u16(2), ...rle];
}

describe('decodePgs', () => {
	it('times a cue from its display set to the set that clears it', () => {
		const sup = new Uint8Array([
			...segment(1_000, PCS, pcs([{ id: 0, x: 100, y: 900 }], { epoch: true })),
			...segment(1_000, PDS, palette),
			...segment(1_000, ODS, ods(0)),
			...segment(1_000, END, []),
			...segment(3_500, PCS, pcs([])),
			...segment(3_500, END, [])
		]);

		const cues = decodePgs(sup);

		expect(cues).toHaveLength(1);
		expect(cues[0]).toMatchObject({ startMs: 1_000, endMs: 3_500, y: 900, frameHeight: 1080 });
		expect(cues[0].bitmap.width).toBe(4);
		expect(Array.from(cues[0].bitmap.ink)).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
	});

	it('keeps one cue through a palette update and starts another for new objects', () => {
		const sup = new Uint8Array([
			...segment(1_000, PCS, pcs([{ id: 0, x: 0, y: 0 }], { epoch: true })),
			...segment(1_000, PDS, palette),
			...segment(1_000, ODS, ods(0)),
			...segment(1_000, END, []),
			...segment(1_500, PCS, pcs([{ id: 0, x: 0, y: 0 }], { paletteOnly: true })),
			...segment(1_500, PDS, palette),
			...segment(1_500, END, []),
			...segment(2_000, PCS, pcs([{ id: 1, x: 0, y: 0 }])),
			...segment(2_000, ODS, ods(1)),
			...segment(2_000, END, [])
		]);

		const cues = decodePgs(sup);

		expect(cues.map((c) => [c.startMs, c.endMs])).toEqual([
			[1_000, 2_000],
			[2_000, 5_000]
		]);
	});

	it('ignores a truncated tail', () => {
		const whole = [
			...segment(1_000, PCS, pcs([{ id: 0, x: 0, y: 0 }], { epoch: true })),
			...segment(1_000, PDS, palette),
			...segment(1_000, ODS, ods(0)),
			...segment(1_000, END, [])
		];
		const sup = new Uint8Array([...whole, ...segment(4_000, PCS, pcs([])).slice(0, 8)]);

		expect(decodePgs(sup)).toHaveLength(1);
	});

	it('drops an object larger than a Blu-ray frame instead of allocating for it', () => {
		// The dimensions are bitstream data: a corrupt or hostile 8000x8000
		// object would ask for 64 MB here and 4 GB at the 16-bit maximum.
		const rle = [1, 1, 2, 2];
		const sup = new Uint8Array([
			...segment(1_000, PCS, pcs([{ id: 0, x: 0, y: 0 }], { epoch: true })),
			...segment(1_000, PDS, palette),
			...segment(1_000, ODS, [
				...u16(0),
				0,
				0x80 | 0x40,
				0,
				0,
				rle.length + 4,
				...u16(8_000),
				...u16(8_000),
				...rle
			]),
			...segment(1_000, END, [])
		]);

		expect(decodePgs(sup)).toHaveLength(0);
	});

	it('clamps a crop that runs past its object', () => {
		const sup = new Uint8Array([
			...segment(
				1_000,
				PCS,
				pcs([{ id: 0, x: 100, y: 900, crop: { width: 3_000, height: 3_000 } }], { epoch: true })
			),
			...segment(1_000, PDS, palette),
			...segment(1_000, ODS, ods(0)),
			...segment(1_000, END, [])
		]);

		const cues = decodePgs(sup);

		expect(cues).toHaveLength(1);
		expect(cues[0].bitmap.width).toBe(4);
		expect(cues[0].bitmap.height).toBe(2);
		expect(Array.from(cues[0].bitmap.ink)).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
	});
});

describe('decodeObjectRle', () => {
	it('expands short and long runs of background and colour', () => {
		// Row 0: 3 background (short), 70 of colour 5 (long). Row 1: 73 background (long).
		const rle = [0, 3, 0, 0xc0, 70, 5, 0, 0, 0, 0x40, 73, 0, 0];
		const pixels = decodeObjectRle({ width: 73, height: 2, data: [new Uint8Array(rle)] });

		expect(Array.from(pixels.slice(0, 4))).toEqual([0, 0, 0, 5]);
		expect(pixels[72]).toBe(5);
		expect(pixels.slice(73).every((p) => p === 0)).toBe(true);
	});
});

describe('bitmapToPgm', () => {
	it('writes black glyphs on white with a margin', () => {
		const pgm = bitmapToPgm({ width: 2, height: 1, ink: new Uint8Array([1, 0]) }, { margin: 1 });
		const header = 'P5\n4 3\n255\n';

		expect(pgm.subarray(0, header.length).toString('ascii')).toBe(header);
		expect(Array.from(pgm.subarray(header.length))).toEqual([
			255, 255, 255, 255, 255, 0, 255, 255, 255, 255, 255, 255
		]);
	});

	it('enlarges each pixel by the scale', () => {
		const pgm = bitmapToPgm(
			{ width: 2, height: 1, ink: new Uint8Array([1, 0]) },
			{ margin: 0, scale: 2 }
		);
		const header = 'P5\n4 2\n255\n';

		expect(pgm.subarray(0, header.length).toString('ascii')).toBe(header);
		expect(Array.from(pgm.subarray(header.length))).toEqual([0, 0, 255, 255, 0, 0, 255, 255]);
	});
});
