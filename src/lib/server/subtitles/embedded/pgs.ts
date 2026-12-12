/**
 * Blu-ray PGS (Presentation Graphic Stream) subtitle decoder.
 *
 * Reads a `.sup` stream (what `ffmpeg -c:s copy -f sup` writes) into timed
 * bitmaps ready for OCR. Each segment starts with "PG", a 90 kHz
 * presentation timestamp, a type and a length. A display set runs from a
 * presentation composition segment (PCS) to an END segment and carries the
 * palettes (PDS), window definitions (WDS) and run-length encoded objects
 * (ODS) to show; a display set that composes no object clears the screen.
 */

const SEGMENT_PDS = 0x14;
const SEGMENT_ODS = 0x15;
const SEGMENT_PCS = 0x16;
const SEGMENT_END = 0x80;

const ODS_FIRST_IN_SEQUENCE = 0x80;
const COMPOSITION_EPOCH_START = 0x80;
const OBJECT_CROPPED = 0x40;

/**
 * Largest object edge accepted. Both the object dimensions and the display-set
 * crops below are bitstream data: a corrupt track can claim a 65535x65535
 * object, which asks for gigabytes before anything is read. No Blu-ray frame is
 * wider than 4096, so anything past it is refused, as the VobSub decoder does.
 */
const MAX_OBJECT_DIMENSION = 4096;

/** Display length for a cue nothing clears. */
const LAST_CUE_MS = 3_000;
/** Longest a cue is assumed to stay on screen when nothing clears it. */
const MAX_CUE_MS = 10_000;

/** Opaque, bright pixels are the glyphs; the outline is dark, the rest transparent. */
const INK_MIN_ALPHA = 128;
const INK_MIN_LUMA = 128;

export interface PgsBitmap {
	width: number;
	height: number;
	/** One byte per pixel: 1 for glyph ink, 0 for background */
	ink: Uint8Array;
}

export interface PgsCue {
	startMs: number;
	endMs: number;
	bitmap: PgsBitmap;
	/** Top of the composed bitmap on the video frame, to tell top from bottom cues */
	y: number;
	/** Height of the video frame the composition was made for */
	frameHeight: number;
}

interface PaletteEntry {
	luma: number;
	alpha: number;
}

export interface PgsObject {
	width: number;
	height: number;
	data: Uint8Array[];
}

interface CompositionObject {
	objectId: number;
	x: number;
	y: number;
	crop: { x: number; y: number; width: number; height: number } | null;
}

interface Composition {
	ptsMs: number;
	frameHeight: number;
	state: number;
	paletteUpdateOnly: boolean;
	paletteId: number;
	objects: CompositionObject[];
}

/** Decode a whole PGS stream into cues with their bitmaps. A malformed tail is ignored. */
export function decodePgs(sup: Uint8Array): PgsCue[] {
	const view = new DataView(sup.buffer, sup.byteOffset, sup.byteLength);
	const palettes = new Map<number, PaletteEntry[]>();
	const objects = new Map<number, PgsObject>();

	const cues: PgsCue[] = [];
	let open: PgsCue | null = null;
	let composition: Composition | null = null;
	let objectsChanged = false;

	const close = (atMs: number) => {
		if (!open) return;
		open.endMs = Math.min(Math.max(atMs, open.startMs), open.startMs + MAX_CUE_MS);
		if (open.endMs > open.startMs) cues.push(open);
		open = null;
	};

	let offset = 0;
	while (offset + 13 <= sup.length) {
		if (sup[offset] !== 0x50 || sup[offset + 1] !== 0x47) break; // "PG"
		const ptsMs = Math.round(view.getUint32(offset + 2) / 90);
		const type = sup[offset + 10];
		const size = view.getUint16(offset + 11);
		const start = offset + 13;
		const end = start + size;
		if (end > sup.length) break;
		const payload = sup.subarray(start, end);
		offset = end;

		if (type === SEGMENT_PCS) {
			composition = readComposition(payload, ptsMs);
			objectsChanged = false;
			if (composition?.state === COMPOSITION_EPOCH_START) {
				objects.clear();
				palettes.clear();
			}
		} else if (type === SEGMENT_PDS) {
			readPalette(payload, palettes);
		} else if (type === SEGMENT_ODS) {
			if (readObject(payload, objects)) objectsChanged = true;
		} else if (type === SEGMENT_END && composition) {
			const current: Composition = composition;
			composition = null;
			if (current.objects.length === 0) {
				close(current.ptsMs);
				continue;
			}
			// A palette update (a fade) or the same objects shown again keep the cue.
			if (open && (current.paletteUpdateOnly || !objectsChanged)) continue;
			const rendered = render(current, objects, palettes.get(current.paletteId) ?? []);
			if (!rendered) continue;
			close(current.ptsMs);
			open = {
				startMs: current.ptsMs,
				endMs: current.ptsMs,
				bitmap: rendered.bitmap,
				y: rendered.y,
				frameHeight: current.frameHeight
			};
		}
	}
	const last = open as PgsCue | null;
	if (last) close(last.startMs + LAST_CUE_MS);
	return cues;
}

function readComposition(p: Uint8Array, ptsMs: number): Composition | null {
	if (p.length < 11) return null;
	const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
	const count = p[10];
	const objects: CompositionObject[] = [];
	let o = 11;
	for (let i = 0; i < count && o + 8 <= p.length; i++) {
		const cropped = (p[o + 3] & OBJECT_CROPPED) !== 0;
		const object: CompositionObject = {
			objectId: v.getUint16(o),
			x: v.getUint16(o + 4),
			y: v.getUint16(o + 6),
			crop: null
		};
		o += 8;
		if (cropped && o + 8 <= p.length) {
			object.crop = {
				x: v.getUint16(o),
				y: v.getUint16(o + 2),
				width: v.getUint16(o + 4),
				height: v.getUint16(o + 6)
			};
			o += 8;
		}
		objects.push(object);
	}
	return {
		ptsMs,
		frameHeight: v.getUint16(2),
		state: p[7],
		paletteUpdateOnly: p[8] === 0x80,
		paletteId: p[9],
		objects
	};
}

function readPalette(p: Uint8Array, palettes: Map<number, PaletteEntry[]>): void {
	if (p.length < 2) return;
	const palette = palettes.get(p[0]) ?? [];
	for (let o = 2; o + 5 <= p.length; o += 5) {
		palette[p[o]] = { luma: p[o + 1], alpha: p[o + 4] };
	}
	palettes.set(p[0], palette);
}

/** Returns true when the segment started or continued an object. */
function readObject(p: Uint8Array, objects: Map<number, PgsObject>): boolean {
	if (p.length < 4) return false;
	const id = (p[0] << 8) | p[1];
	if (p[3] & ODS_FIRST_IN_SEQUENCE) {
		if (p.length < 11) return false;
		const width = (p[7] << 8) | p[8];
		const height = (p[9] << 8) | p[10];
		if (width > MAX_OBJECT_DIMENSION || height > MAX_OBJECT_DIMENSION) return false;
		objects.set(id, { width, height, data: [p.subarray(11)] });
		return true;
	}
	const object = objects.get(id);
	if (object) object.data.push(p.subarray(4));
	return Boolean(object);
}

/** Expand an object's run-length data into palette indices, row by row. */
export function decodeObjectRle(object: PgsObject): Uint8Array {
	const pixels = new Uint8Array(object.width * object.height);
	const rle = new Uint8Array(object.data.reduce((n, d) => n + d.length, 0));
	let at = 0;
	for (const d of object.data) {
		rle.set(d, at);
		at += d.length;
	}

	let x = 0;
	let y = 0;
	let i = 0;
	const put = (count: number, color: number) => {
		const n = Math.min(count, object.width - x);
		if (n <= 0) return;
		if (color !== 0) pixels.fill(color, y * object.width + x, y * object.width + x + n);
		x += n;
	};
	while (i < rle.length && y < object.height) {
		const b = rle[i++];
		if (b !== 0) {
			put(1, b);
			continue;
		}
		const flags = rle[i++] ?? 0;
		if (flags === 0) {
			x = 0;
			y++;
			continue;
		}
		let count = flags & 0x3f;
		if (flags & 0x40) count = (count << 8) | (rle[i++] ?? 0);
		const color = flags & 0x80 ? (rle[i++] ?? 0) : 0;
		put(count, color);
	}
	return pixels;
}

/**
 * A display-set crop truncated to the object it refers to. The crop is
 * bitstream data like the object dimensions, and a crop wider than its object
 * only ever allocated for pixels the decode loops skip anyway.
 */
function clampCrop(
	crop: { x: number; y: number; width: number; height: number },
	object: PgsObject
): { x: number; y: number; width: number; height: number } | null {
	const x = Math.min(crop.x, object.width);
	const y = Math.min(crop.y, object.height);
	const width = Math.min(crop.width, object.width - x);
	const height = Math.min(crop.height, object.height - y);
	return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function render(
	composition: Composition,
	objects: Map<number, PgsObject>,
	palette: PaletteEntry[]
): { bitmap: PgsBitmap; y: number } | null {
	const placed = composition.objects.flatMap((c) => {
		const object = objects.get(c.objectId);
		if (!object || object.width === 0 || object.height === 0) return [];
		const crop = clampCrop(
			c.crop ?? { x: 0, y: 0, width: object.width, height: object.height },
			object
		);
		if (!crop) return [];
		return [{ c, object, crop, pixels: decodeObjectRle(object) }];
	});
	if (placed.length === 0) return null;

	const left = Math.min(...placed.map((p) => p.c.x));
	const top = Math.min(...placed.map((p) => p.c.y));
	const width = Math.max(...placed.map((p) => p.c.x + p.crop.width)) - left;
	const height = Math.max(...placed.map((p) => p.c.y + p.crop.height)) - top;
	const ink = new Uint8Array(width * height);
	let inked = 0;

	for (const { c, object, crop, pixels } of placed) {
		for (let row = 0; row < crop.height && crop.y + row < object.height; row++) {
			for (let col = 0; col < crop.width && crop.x + col < object.width; col++) {
				const entry = palette[pixels[(crop.y + row) * object.width + crop.x + col]];
				if (entry && entry.alpha >= INK_MIN_ALPHA && entry.luma >= INK_MIN_LUMA) {
					ink[(c.y - top + row) * width + (c.x - left + col)] = 1;
					inked++;
				}
			}
		}
	}
	if (inked === 0) return null;
	return { bitmap: { width, height, ink }, y: top };
}

/**
 * The bitmap as a binary PGM (P5) image, black glyphs on white with a
 * margin: the layout Tesseract reads best. `scale` enlarges small
 * (DVD-resolution) glyphs pixel by pixel.
 */
export function bitmapToPgm(
	bitmap: PgsBitmap,
	{ margin = 12, scale = 1 }: { margin?: number; scale?: number } = {}
): Buffer {
	const width = bitmap.width * scale + margin * 2;
	const height = bitmap.height * scale + margin * 2;
	const header = Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii');
	const body = Buffer.alloc(width * height, 255);
	for (let y = 0; y < bitmap.height * scale; y++) {
		const row = Math.floor(y / scale) * bitmap.width;
		for (let x = 0; x < bitmap.width * scale; x++) {
			if (bitmap.ink[row + Math.floor(x / scale)]) body[(y + margin) * width + x + margin] = 0;
		}
	}
	return Buffer.concat([header, body]);
}
