import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	AUDIO_EXTENSIONS,
	collectAudioFiles,
	MIN_AUDIO_BYTES,
	readAudioTags
} from './audio-folder.js';

/** A RIFF sub-chunk, padded to an even length as the format requires. */
function chunk(id: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.write(id, 0, 'ascii');
	header.writeUInt32LE(body.length, 4);
	const padding = body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
	return Buffer.concat([header, body, padding]);
}

/** A PCM WAV file with a LIST/INFO tag block, as real rippers write it. */
function taggedWav(tags: Record<string, string>, seconds: number): Buffer {
	const sampleRate = 44100;
	const channels = 2;
	const bitsPerSample = 16;
	const blockAlign = (channels * bitsPerSample) / 8;

	const fmt = Buffer.alloc(16);
	fmt.writeUInt16LE(1, 0); // PCM
	fmt.writeUInt16LE(channels, 2);
	fmt.writeUInt32LE(sampleRate, 4);
	fmt.writeUInt32LE(sampleRate * blockAlign, 8);
	fmt.writeUInt16LE(blockAlign, 12);
	fmt.writeUInt16LE(bitsPerSample, 14);

	const info = Buffer.concat([
		Buffer.from('INFO', 'ascii'),
		...Object.entries(tags).map(([id, value]) => chunk(id, Buffer.from(`${value}\0`, 'utf8')))
	]);

	const body = Buffer.concat([
		Buffer.from('WAVE', 'ascii'),
		chunk('fmt ', fmt),
		chunk('LIST', info),
		chunk('data', Buffer.alloc(sampleRate * blockAlign * seconds))
	]);
	const riff = Buffer.alloc(8);
	riff.write('RIFF', 0, 'ascii');
	riff.writeUInt32LE(body.length, 4);
	return Buffer.concat([riff, body]);
}

/** A FLAC file whose header states 16 bit, 44.1 kHz and a length, with `data` after it. */
function flac(seconds: number, data: Buffer): Buffer {
	const info = Buffer.alloc(34);
	info.writeUInt16BE(4096, 0);
	info.writeUInt16BE(4096, 2);
	const samples = BigInt(44100 * seconds);
	info.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (15n << 36n) | samples, 10);
	return Buffer.concat([Buffer.from('fLaC'), Buffer.from([0x80, 0, 0, 34]), info, data]);
}

function uint32(...values: number[]): Buffer {
	const bytes = Buffer.alloc(4 * values.length);
	values.forEach((value, index) => bytes.writeUInt32BE(value, 4 * index));
	return bytes;
}

/** An MP4 box: its length, its name and what it holds. */
function box(name: string, ...parts: Buffer[]): Buffer {
	const body = Buffer.concat(parts);
	return Buffer.concat([uint32(body.length + 8), Buffer.from(name, 'latin1'), body]);
}

/** Two seconds of AAC in an MP4 whose first box names no brand. */
function unbrandedM4a(): Buffer {
	const samples = 86 * 1024;
	const decoder = box(
		'esds',
		uint32(0),
		Buffer.from([3, 25, 0, 1, 0, 4, 17, 0x40, 0x15, 0, 0, 0]),
		uint32(128_000, 128_000),
		Buffer.from([5, 2, 0x12, 0x10, 6, 1, 2])
	);
	const sound = box(
		'mp4a',
		Buffer.alloc(6),
		Buffer.from([0, 1]),
		Buffer.alloc(8),
		Buffer.from([0, 2, 0, 16]),
		Buffer.alloc(4),
		uint32(44_100 * 65_536),
		decoder
	);
	const table = box('stbl', box('stsd', uint32(0, 1), sound), box('stts', uint32(0, 1, 86, 1024)));
	const media = box(
		'mdia',
		box('mdhd', uint32(0, 0, 0, 44_100, samples, 0x55c40000)),
		box('hdlr', uint32(0, 0), Buffer.from('soun'), Buffer.alloc(13)),
		box('minf', box('smhd', uint32(0, 0)), table)
	);
	const track = box('trak', box('tkhd', uint32(7, 0, 0, 1, 0, samples), Buffer.alloc(60)), media);
	const movie = box(
		'moov',
		box('mvhd', uint32(0, 0, 0, 44_100, samples, 65_536), Buffer.alloc(72), uint32(2)),
		track
	);
	return Buffer.concat([
		box('ftyp', Buffer.alloc(4), uint32(0)),
		movie,
		box('mdat', Buffer.alloc(100 * 1024))
	]);
}

/** Bytes that are no audio, the same ones every time. */
function junk(): Buffer {
	const bytes = Buffer.alloc(100 * 1024);
	let value = 7;
	for (let index = 0; index < bytes.length; index++) {
		value = (value * 1_103_515_245 + 12_345) & 0x7fffffff;
		bytes[index] = value >> 16;
	}
	return bytes;
}

describe('reading tags from audio files on disk', () => {
	let root: string;

	beforeAll(async () => {
		root = await mkdtemp(path.join(tmpdir(), 'audio-folder-tags-'));
		const album = path.join(root, 'Artist', 'Album (2001)');
		await mkdir(album, { recursive: true });
		await writeFile(
			path.join(album, '01 - One.wav'),
			taggedWav({ INAM: 'One', IART: 'Artist', IPRD: 'Album', ICRD: '2001', ITRK: '1' }, 1)
		);
		// Big enough to pass the size gate, but not audio: the tag read must fail softly.
		await writeFile(path.join(album, '02 - Broken.flac'), Buffer.alloc(MIN_AUDIO_BYTES, 0x41));
		// Too small to be audio at all.
		await writeFile(path.join(album, '03 - Stub.mp3'), Buffer.alloc(16));
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('reads the common tags and the stream format', async () => {
		const file = path.join(root, 'Artist', 'Album (2001)', '01 - One.wav');
		const tags = await readAudioTags(file, '01 - One.wav', '01 - One.wav', 0);

		expect(tags).toMatchObject({
			title: 'One',
			artist: 'Artist',
			album: 'Album',
			year: 2001,
			trackNumber: 1,
			format: 'WAVE',
			bitDepth: 16,
			sampleRateHz: 44100,
			channels: 2,
			durationSeconds: 1,
			bitrateKbps: 1411
		});
	});

	it('keeps a file whose tags cannot be read, with empty tags', async () => {
		const file = path.join(root, 'Artist', 'Album (2001)', '02 - Broken.flac');
		const tags = await readAudioTags(file, '02 - Broken.flac', '02 - Broken.flac', MIN_AUDIO_BYTES);

		expect(tags.absolutePath).toBe(file);
		expect(tags.title).toBeNull();
		expect(tags.album).toBeNull();
		expect(tags.durationSeconds).toBeNull();
	});

	const read = async (name: string, content: Buffer) => {
		const folder = await mkdtemp(path.join(root, '.'));
		await writeFile(path.join(folder, name), content);
		return readAudioTags(path.join(folder, name), name, name, content.length);
	};

	it.each([...AUDIO_EXTENSIONS])('marks a %s that holds no audio as unreadable', async (type) => {
		const tags = await read(`damaged${type}`, Buffer.alloc(MIN_AUDIO_BYTES, 1));

		expect(tags).toMatchObject({ unreadable: true, title: null, format: null });
	});

	it.each([
		{ what: 'without a title', name: 'untitled.wav', content: taggedWav({}, 1) },
		{ what: 'without a length', name: 'streamed.flac', content: flac(0, Buffer.alloc(100 * 1024)) },
		{ what: 'in an MP4 that names no brand', name: 'unbranded.m4a', content: unbrandedM4a() }
	])('does not mark audio $what', async ({ name, content }) => {
		const tags = await read(name, content);

		expect(tags).toMatchObject({ title: null, sampleRateHz: 44100 });
		expect(tags.unreadable).toBeUndefined();
	});

	// To find these the audio itself would have to be decoded.
	it.each([
		{ what: 'after an intact header', name: 'header.flac', content: flac(180, junk()) },
		{ what: 'that looks like one frame by chance', name: 'chance.mp3', content: junk() }
	])('does not notice damage $what', async ({ name, content }) => {
		expect((await read(name, content)).unreadable).toBeUndefined();
	});

	it('walks a folder, tagging audio and skipping stubs', async () => {
		const files = await collectAudioFiles(root);

		expect(files.map((file) => file.fileName).sort()).toEqual(['01 - One.wav', '02 - Broken.flac']);
		expect(files.find((file) => file.fileName === '01 - One.wav')?.album).toBe('Album');
	});
});
