import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IndexedSubtitleReader } from './mkv-subtitles.js';

function bytes(value: number, width = 0): Buffer {
	const hex = value.toString(16);
	const raw = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
	return raw.length >= width ? raw : Buffer.concat([Buffer.alloc(width - raw.length), raw]);
}

/** One EBML element, its size written on `sizeWidth` bytes. */
function el(id: number, content: Buffer | number | string | Buffer[], sizeWidth = 4): Buffer {
	const data = Array.isArray(content)
		? Buffer.concat(content)
		: typeof content === 'number'
			? bytes(content)
			: Buffer.from(content);
	const size = bytes(data.length, sizeWidth);
	size[0] |= 0x80 >> (sizeWidth - 1);
	return Buffer.concat([bytes(id), size, data]);
}

interface Line {
	at: number;
	lasts?: number;
	text: string | Buffer;
}

interface FilmOptions {
	codec?: string;
	header?: string;
	encodings?: Buffer;
	/** Leave the exact positions out of the index. */
	withoutPositions?: boolean;
	/** Say in the index how long each line lasts. */
	withDurations?: boolean;
	startsAt?: number;
	clusterSizeWidth?: number;
}

/** Video track 1 and subtitle track 2, one cluster per line. */
function film(lines: Line[], options: FilmOptions = {}): Buffer {
	const info = el(0x1549a966, [el(0x2ad7b1, 1_000_000)]);
	const tracks = el(0x1654ae6b, [
		el(0xae, [el(0xd7, 1), el(0x83, 1), el(0x86, 'V_MPEG4/ISO/AVC')]),
		el(0xae, [
			el(0xd7, 2),
			el(0x83, 17),
			el(0x86, options.codec ?? 'S_TEXT/UTF8'),
			...(options.header ? [el(0x63a2, options.header)] : []),
			...(options.encodings ? [options.encodings] : [])
		])
	]);
	const clusters: Buffer[] = [];
	const cues = [el(0xbb, [el(0xb3, options.startsAt ?? 0), el(0xb7, [el(0xf7, 1), el(0xf1, 0)])])];
	let position = info.length + tracks.length;
	for (const line of lines) {
		const before = Buffer.concat([
			el(0xe7, line.at),
			el(0xa3, Buffer.concat([Buffer.from([0x81, 0, 0, 0x80]), Buffer.alloc(300, 0xa0)]))
		]);
		const block = Buffer.concat([Buffer.from([0x82, 0, 0, 0]), Buffer.from(line.text)]);
		const group = el(0xa0, [
			el(0xa1, block),
			...(line.lasts === undefined ? [] : [el(0x9b, line.lasts)])
		]);
		const cluster = el(0x1f43b675, [before, group], options.clusterSizeWidth);
		cues.push(
			el(0xbb, [
				el(0xb3, line.at),
				el(0xb7, [
					el(0xf7, 2),
					el(0xf1, position),
					...(options.withoutPositions ? [] : [el(0xf0, before.length)]),
					...(options.withDurations && line.lasts !== undefined ? [el(0xb2, line.lasts)] : [])
				])
			])
		);
		clusters.push(cluster);
		position += cluster.length;
	}
	const segment = el(0x18538067, [info, tracks, ...clusters, el(0x1c53bb6b, cues)], 8);
	return Buffer.concat([el(0x1a45dfa3, [el(0x4282, 'matroska')]), segment]);
}

describe('IndexedSubtitleReader', () => {
	let dir: string;
	const read = async (content: Buffer, streamIndex = 1) => {
		const path = join(dir, 'film.mkv');
		await writeFile(path, content);
		const reader = await IndexedSubtitleReader.open(path, streamIndex);
		const result = (await reader?.readAll()) ?? null;
		await reader?.close();
		return result;
	};

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'mkv-subtitles-'));
	});
	afterEach(() => rm(dir, { recursive: true, force: true }));

	it.each([2, 3, 4, 8])('reads SRT lines when cluster sizes take %i bytes', async (width) => {
		const result = await read(
			film(
				[
					{ at: 1500, lasts: 2000, text: 'Hello\r\n\r\nworld' },
					{ at: 3_723_004, lasts: 996, text: 'Été' }
				],
				{ clusterSizeWidth: width }
			)
		);
		expect(result).toEqual({
			format: 'srt',
			content:
				'1\n00:00:01,500 --> 00:00:03,500\nHello\nworld\n\n' +
				'2\n01:02:03,004 --> 01:02:04,000\nÉté\n'
		});
	});

	it('reads a line longer than one read', async () => {
		const text = 'long '.repeat(2000).trim();
		const result = await read(film([{ at: 0, lasts: 1000, text }]));
		expect(result?.content).toContain(text);
	});

	it('rebuilds ASS events with their times', async () => {
		const result = await read(
			film([{ at: 1500, lasts: 2000, text: '7,0,Default,,0,0,0,,{\\i1}Hi, you' }], {
				codec: 'S_TEXT/ASS',
				header: '[Script Info]\n\n[Events]\nFormat: Layer, Start, End\n'
			})
		);
		expect(result).toEqual({
			format: 'ass',
			content:
				'[Script Info]\n\n[Events]\nFormat: Layer, Start, End\n' +
				'Dialogue: 0,00:00:01.50,00:00:03.50,Default,,0,0,0,,{\\i1}Hi, you\n'
		});
	});

	it('inflates compressed tracks', async () => {
		const encodings = el(0x6d80, [el(0x6240, [el(0x5034, [el(0x4254, 0)])])]);
		const result = await read(
			film([{ at: 0, lasts: 1000, text: deflateSync('packed') }], { encodings })
		);
		expect(result?.content).toContain('packed');
	});

	it('does not keep the whole reads behind the lines in memory', async () => {
		const path = join(dir, 'film.mkv');
		const lines = Array.from({ length: 200 }, (_, i) => ({ at: i * 1000, lasts: 500, text: 'Hi' }));
		await writeFile(path, film(lines));
		const reader = (await IndexedSubtitleReader.open(path, 1))!;
		await reader.readAll();
		const kept = (reader as unknown as { lines: { data: Buffer }[] }).lines;
		const buffers = new Set(kept.map(({ data }) => data.buffer));
		const total = [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0);
		expect(kept).toHaveLength(200);
		expect(total).toBeLessThan(100_000);
		await reader.close();
	});

	it('serves a passage from anywhere without waiting for the rest', async () => {
		const path = join(dir, 'film.mkv');
		const lines = Array.from({ length: 400 }, (_, i) => ({
			at: i * 1000,
			lasts: 500,
			text: `line ${i}`
		}));
		await writeFile(path, film(lines));
		const reader = await IndexedSubtitleReader.open(path, 1);
		const order: string[] = [];
		const passage = reader!.readWindow(390_000, 392_000).then((result) => {
			order.push('passage');
			return result;
		});
		const silence = reader!.readWindow(900_000, 910_000);
		const all = reader!.readAll().then((result) => {
			order.push('all');
			return result;
		});
		expect(String((await passage)?.content).match(/line \d+/g)).toEqual([
			'line 390',
			'line 391',
			'line 392'
		]);
		expect((await silence)?.content).toBe('');
		expect(String((await all)?.content).match(/line \d+/g)).toHaveLength(400);
		expect(order).toEqual(['passage', 'all']);
		await reader!.close();
	});

	/** A composition of `objects` pictures, and the end of the display set. */
	const picture = (objects: number) =>
		Buffer.from([0x16, 0, 11, 7, 128, 4, 56, 16, 0, 1, 0x80, 0, 0, objects, 0x80, 0, 0]);

	it('rebuilds a .sup file from Blu-ray pictures, compressed or not', async () => {
		const shown = picture(1);
		const lines = [
			{ at: 1000, text: shown },
			{ at: 2500, lasts: 10, text: picture(0) }
		];
		const plain = await read(film(lines, { codec: 'S_HDMV/PGS' }));
		expect(plain?.format).toBe('sup');
		const sup = plain!.content as Buffer;
		// Two segments per picture, each with its 10-byte header.
		expect(sup.length).toBe(2 * (shown.length + 20));
		expect(sup.toString('latin1', 0, 2)).toBe('PG');
		expect(sup.readUInt32BE(2)).toBe(90_000);
		expect(sup.subarray(10, 24)).toEqual(shown.subarray(0, 14));
		expect(sup.readUInt32BE(shown.length + 20 + 2)).toBe(225_000);

		const zlib = el(0x6d80, [el(0x6240, [el(0x5034, [el(0x4254, 0)])])]);
		const packed = lines.map((line) => ({ ...line, text: deflateSync(line.text) }));
		const inflated = await read(film(packed, { codec: 'S_HDMV/PGS', encodings: zlib }));
		expect(inflated?.content).toEqual(sup);
	});

	it('does not trust an index without the pictures that clear the screen', async () => {
		const lines = Array.from({ length: 8 }, (_, i) => ({ at: i * 1000, text: picture(1) }));
		expect(await read(film(lines, { codec: 'S_HDMV/PGS' }))).toBeNull();
	});

	describe('readTimings', () => {
		const timings = async (content: Buffer) => {
			const path = join(dir, 'film.mkv');
			await writeFile(path, content);
			const reader = (await IndexedSubtitleReader.open(path, 1))!;
			const result = await reader.readTimings();
			await reader.close();
			return result;
		};
		const lines = [
			{ at: 1500, lasts: 2000, text: 'Hello' },
			{ at: 5000, lasts: 1000, text: 'you' }
		];

		it('takes the times of text from the index alone', async () => {
			const content = film(lines, { withDurations: true });
			// Unreadable lines: only the index can give the times.
			content.fill(0, content.indexOf('Hello') - 40, content.indexOf('Hello') + 5);
			expect(await timings(content)).toEqual([
				{ startMs: 1500, endMs: 3500, bytes: null },
				{ startMs: 5000, endMs: 6000, bytes: null }
			]);
		});

		it('reads the lines when the index does not say how long they last', async () => {
			expect(await timings(film(lines))).toEqual([
				{ startMs: 1500, endMs: 3500, bytes: 5 },
				{ startMs: 5000, endMs: 6000, bytes: 3 }
			]);
		});

		it('reads pictures for their size even when the index has their durations', async () => {
			const pictures = [
				{ at: 1000, lasts: 1500, text: picture(1) },
				{ at: 2500, lasts: 10, text: picture(0) }
			];
			const content = film(pictures, { codec: 'S_HDMV/PGS', withDurations: true });
			expect((await timings(content))?.map(({ bytes }) => bytes)).toEqual([17, 17]);
		});
	});

	it('gives up a passage when the reading stops', async () => {
		const path = join(dir, 'film.mkv');
		await writeFile(path, film([{ at: 0, lasts: 500, text: 'x' }]));
		const reader = await IndexedSubtitleReader.open(path, 1);
		const passage = reader!.readWindow(0, 1000);
		expect(await reader!.readAll(AbortSignal.abort())).toBeNull();
		expect(await passage).toBeNull();
		await reader!.close();
	});

	it('gives up when the index or the track cannot be relied on', async () => {
		const line = { at: 5000, lasts: 1000, text: 'x' };
		expect(await read(film([line], { withoutPositions: true }))).toBeNull();
		expect(await read(film([]))).toBeNull();
		expect(await read(film([{ at: 5000, text: 'no duration' }]))).toBeNull();
		expect(await read(film([line], { codec: 'S_VOBSUB' }))).toBeNull();
		expect(await read(film([line], { startsAt: 3000 }))).toBeNull();
		expect(await read(film([line]), 0)).toBeNull();
		expect(await read(Buffer.from('not a video at all'))).toBeNull();
	});
});
