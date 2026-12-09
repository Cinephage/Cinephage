/**
 * DVD (VobSub) subtitle decoder.
 *
 * Each packet is one SPU: two-bit run-length pixels stored as two
 * interlaced fields, then control sequences that set the four colours
 * (indices into the 16-colour palette of the track's idx header), their
 * transparency, the display rectangle and when the picture appears and
 * goes away. ffprobe hands the packets and the idx header over as hex
 * dumps (`-show_packets -show_data`, `-show_streams -show_data`).
 */

import type { PgsBitmap, PgsCue } from './pgs.js';

const CMD_FORCE_START = 0x00;
const CMD_START = 0x01;
const CMD_STOP = 0x02;
const CMD_COLORS = 0x03;
const CMD_ALPHA = 0x04;
const CMD_AREA = 0x05;
const CMD_OFFSETS = 0x06;
const CMD_END = 0xff;

/** Control sequence dates count in units of 1024 ticks of a 90 kHz clock. */
const DATE_UNIT_MS = 1024 / 90;
const LAST_CUE_MS = 3_000;
const MAX_CUE_MS = 10_000;

/** A colour slot is ink when it is mostly opaque and bright. */
const INK_MIN_ALPHA = 8;
const INK_MIN_LUMA = 128;

export interface VobsubPacket {
	ptsMs: number;
	/** Container duration, when the muxer stored one */
	durationMs: number | null;
	data: Uint8Array;
}

/** Bytes of an ffprobe hex dump ("00000000: 07ff 07e1 ...  ascii"). */
export function parseHexDump(dump: string): Uint8Array {
	const bytes: number[] = [];
	for (const line of dump.split('\n')) {
		const match = /^[0-9a-f]{8}: ((?:[0-9a-f]{2,4} ?)+)/i.exec(line);
		if (!match) continue;
		for (const group of match[1].trim().split(' ')) {
			for (let i = 0; i + 1 < group.length; i += 2) bytes.push(parseInt(group.slice(i, i + 2), 16));
		}
	}
	return new Uint8Array(bytes);
}

/** The 16 palette luma values from a VobSub idx header ("palette: 000000, f0f0f0, ..."). */
export function parseIdxPalette(idx: string): number[] {
	const line = /^palette:\s*(.+)$/im.exec(idx);
	const colors = (line?.[1] ?? '')
		.split(',')
		.map((c) => parseInt(c.trim(), 16))
		.filter((c) => Number.isFinite(c));
	const luma = colors.map((rgb) => {
		const r = (rgb >> 16) & 0xff;
		const g = (rgb >> 8) & 0xff;
		const b = rgb & 0xff;
		return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
	});
	// A missing or short palette: the usual DVD layout of black, white, greys.
	while (luma.length < 16) luma.push(luma.length === 1 ? 240 : luma.length === 0 ? 0 : 128);
	return luma;
}

/** The frame height from a VobSub idx header ("size: 720x480"), or null. */
export function parseIdxHeight(idx: string): number | null {
	const match = /^size:\s*\d+x(\d+)/im.exec(idx);
	return match ? Number(match[1]) : null;
}

interface SpuControl {
	startMs: number | null;
	stopMs: number | null;
	colors: number[];
	alpha: number[];
	area: { x1: number; x2: number; y1: number; y2: number } | null;
	offsets: [number, number] | null;
}

function readControl(spu: Uint8Array): SpuControl | null {
	if (spu.length < 4) return null;
	const u16 = (o: number) => (spu[o] << 8) | spu[o + 1];
	const control: SpuControl = {
		startMs: null,
		stopMs: null,
		colors: [0, 1, 2, 3],
		alpha: [0, 15, 15, 15],
		area: null,
		offsets: null
	};
	let at = u16(2);
	for (let guard = 0; guard < 64 && at + 4 <= spu.length; guard++) {
		const dateMs = u16(at) * DATE_UNIT_MS;
		const next = u16(at + 2);
		let p = at + 4;
		while (p < spu.length) {
			const cmd = spu[p++];
			if (cmd === CMD_END) break;
			if (cmd === CMD_FORCE_START || cmd === CMD_START) control.startMs ??= dateMs;
			else if (cmd === CMD_STOP) control.stopMs = dateMs;
			else if (cmd === CMD_COLORS || cmd === CMD_ALPHA) {
				if (p + 2 > spu.length) return null;
				const values = [spu[p + 1] & 0x0f, spu[p + 1] >> 4, spu[p] & 0x0f, spu[p] >> 4];
				if (cmd === CMD_COLORS) control.colors = values;
				else control.alpha = values;
				p += 2;
			} else if (cmd === CMD_AREA) {
				if (p + 6 > spu.length) return null;
				control.area = {
					x1: (spu[p] << 4) | (spu[p + 1] >> 4),
					x2: ((spu[p + 1] & 0x0f) << 8) | spu[p + 2],
					y1: (spu[p + 3] << 4) | (spu[p + 4] >> 4),
					y2: ((spu[p + 4] & 0x0f) << 8) | spu[p + 5]
				};
				p += 6;
			} else if (cmd === CMD_OFFSETS) {
				if (p + 4 > spu.length) return null;
				control.offsets = [u16(p), u16(p + 2)];
				p += 4;
			} else {
				break; // Unknown command: its length is unknown too.
			}
		}
		if (next === at) break;
		at = next;
	}
	return control;
}

/** Expand the two interlaced fields into colour slots 0..3, row by row. */
export function decodeSpuPixels(
	spu: Uint8Array,
	width: number,
	height: number,
	offsets: [number, number]
): Uint8Array {
	const pixels = new Uint8Array(width * height);
	for (let field = 0; field < 2; field++) {
		let nibble = offsets[field] * 2;
		const end = spu.length * 2;
		const read = () => {
			if (nibble >= end) return 0;
			const byte = spu[nibble >> 1];
			const value = nibble & 1 ? byte & 0x0f : byte >> 4;
			nibble++;
			return value;
		};
		for (let y = field; y < height; y += 2) {
			let x = 0;
			while (x < width && nibble < end) {
				let v = read();
				if (v < 0x4) {
					v = (v << 4) | read();
					if (v < 0x10) {
						v = (v << 4) | read();
						if (v < 0x40) v = (v << 4) | read();
					}
				}
				const color = v & 0x3;
				let run = v >> 2;
				if (run === 0) run = width - x;
				const n = Math.min(run, width - x);
				if (color !== 0) pixels.fill(color, y * width + x, y * width + x + n);
				x += n;
			}
			if (nibble & 1) nibble++; // Each row starts on a byte.
		}
	}
	return pixels;
}

/** Decode a track's packets into cues with bitmaps, in the shape the PGS decoder gives. */
export function decodeVobsub(
	packets: VobsubPacket[],
	paletteLuma: number[],
	frameHeight: number | null
): PgsCue[] {
	const sorted = [...packets].sort((a, b) => a.ptsMs - b.ptsMs);
	const cues: PgsCue[] = [];
	sorted.forEach((packet, i) => {
		const control = readControl(packet.data);
		if (!control?.area || !control.offsets) return;
		const width = control.area.x2 - control.area.x1 + 1;
		const height = control.area.y2 - control.area.y1 + 1;
		if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return;

		const slots = decodeSpuPixels(packet.data, width, height, control.offsets);
		const ink = new Uint8Array(width * height);
		const inkSlot = control.colors.map(
			(color, slot) =>
				control.alpha[slot] >= INK_MIN_ALPHA && (paletteLuma[color] ?? 0) >= INK_MIN_LUMA
		);
		let inked = 0;
		for (let p = 0; p < slots.length; p++) {
			if (inkSlot[slots[p]]) {
				ink[p] = 1;
				inked++;
			}
		}
		if (inked === 0) return;

		const startMs = Math.round(packet.ptsMs + (control.startMs ?? 0));
		const next = sorted[i + 1]?.ptsMs;
		const endCandidate =
			control.stopMs !== null
				? packet.ptsMs + control.stopMs
				: packet.durationMs
					? packet.ptsMs + packet.durationMs
					: (next ?? startMs + LAST_CUE_MS);
		const endMs = Math.round(Math.min(endCandidate, next ?? Infinity, startMs + MAX_CUE_MS));
		if (endMs <= startMs) return;
		const bitmap: PgsBitmap = { width, height, ink };
		cues.push({
			startMs,
			endMs,
			bitmap,
			y: control.area.y1,
			frameHeight: frameHeight ?? 0
		});
	});
	return cues;
}
