/**
 * A downloaded file goes to the track with its number. A single is numbered 1,
 * whatever song of the album it is, so there its title decides. A title is no
 * better a witness than a number, though, and a file on the wrong track can
 * replace a song later.
 *
 * The importer and the files are real, on a test database and temporary folders.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '#lib/server/db/schema.js';
import { HELD_BACK_FILES_PHRASE } from '#lib/types/activity.js';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper.js';

const testDb = createTestDb();
/** The names of a download in the order in which the folder is read. */
const order = vi.hoisted(() => ({ names: [] as string[] }));
/** The file of which the tag reader finds the tags and no audio. */
const damaged = vi.hoisted(() => ({ name: '' }));

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

// The guard caches the root folders, and every test here has new ones.
vi.mock('#lib/server/filesystem/path-guard.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	isPathInsideManagedRoot: async () => true
}));

vi.mock('./audio-folder.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('./audio-folder.js')>();
	return {
		...original,
		collectAudioFiles: async (root: string) =>
			(await original.collectAudioFiles(root))
				.map((file) => (file.fileName === damaged.name ? { ...file, unreadable: true } : file))
				.sort((a, b) => order.names.indexOf(a.fileName) - order.names.indexOf(b.fileName))
	};
});

vi.stubGlobal('fetch', async () => {
	throw new Error('These tests have no network');
});

const { musicImportService } = await import('./MusicImportService.js');

const RELEASE = 'The Paper Lanterns - Glass Harbour 24BIT FLAC';
const OTHER_SONGS = `The ${HELD_BACK_FILES_PHRASE} are other songs than the files they would replace`;
/** Windows takes a broken link for a file that is there, so an upgrade leaves it alone and moves. */
const numbersPastBrokenLink = process.platform === 'win32';

/**
 * A file is written as "disc-track title [recording]". The recording is what is
 * heard, and it is left out where the title says it. "1 [Night Ferry]" has no
 * title. A track of an album is written the same way, without its number.
 */
interface Song {
	disc: number | null;
	track: number | null;
	title: string | null;
	recording: string;
}
function song(text: string): Song {
	const [, disc, track, title, recording] = /^(?:(?:(\d+)-)?(\d+) )?([^[]*?)(?: ?\[(.+)\])?$/.exec(
		text
	)!;
	return {
		disc: disc ? Number(disc) : null,
		track: track ? Number(track) : null,
		title: title || null,
		recording: recording ?? title
	};
}

/** Seconds. Another recording has another length, also another one of the same song. */
const lengths = new Map<string, number>();
function lengthOf(recording: string): number {
	if (!lengths.has(recording)) lengths.set(recording, 40 + 20 * lengths.size);
	return lengths.get(recording)!;
}

/** Whether files are named after their title tag, as a tagger does it. */
let namedByTitle = false;

const written: Array<{ recording: string; bits: number; bytes: Buffer }> = [];

/** An ID3 tag with the title, the number and the disc. */
function tag({ disc, track, title }: Song): Buffer {
	const size = (n: number) =>
		Buffer.from([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
	const frame = (id: string, value: string | number | null) => {
		if (value === null) return Buffer.alloc(0);
		const text = Buffer.concat([Buffer.from([3]), Buffer.from(String(value))]);
		return Buffer.concat([Buffer.from(id), size(text.length), Buffer.alloc(2), text]);
	};
	const frames = Buffer.concat([frame('TIT2', title), frame('TRCK', track), frame('TPOS', disc)]);
	return Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0]), size(frames.length), frames]);
}

/** WAV audio as long as the recording is, at a low rate to keep it small. */
function audio(file: Song, bits: 16 | 24): Buffer {
	const chunk = (id: string, data: Buffer) => {
		const header = Buffer.alloc(8);
		header.write(id);
		header.writeUInt32LE(data.length, 4);
		return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
	};
	const rate = 1000;
	const format = Buffer.alloc(16);
	format.writeUInt16LE(1, 0);
	format.writeUInt16LE(1, 2);
	format.writeUInt32LE(rate, 4);
	format.writeUInt32LE((rate * bits) / 8, 8);
	format.writeUInt16LE(bits / 8, 12);
	format.writeUInt16LE(bits, 14);
	const samples = Buffer.alloc((lengthOf(file.recording) * rate * bits) / 8, file.recording);
	const bytes = chunk(
		'RIFF',
		Buffer.concat([
			Buffer.from('WAVE'),
			chunk('fmt ', format),
			chunk('data', samples),
			chunk('id3 ', tag(file))
		])
	);
	written.push({ recording: file.recording, bits, bytes });
	return bytes;
}

let base: string;
let albumFolder: string;
let job: string;

beforeEach(async () => {
	written.length = 0;
	lengths.clear();
	order.names = [];
	damaged.name = '';
	namedByTitle = false;
	clearTestDb(testDb);
	testDb.db.delete(schema.blocklist).run();
	base = await mkdtemp(join(tmpdir(), 'cinephage-match-by-title-'));
	albumFolder = join(base, 'library', 'The Paper Lanterns', 'Glass Harbour');
	job = join(base, 'complete', 'music', RELEASE);
	const { db } = testDb;
	db.insert(schema.scoringProfiles)
		.values({
			id: 'hires',
			name: 'Hi-res',
			mediaKind: 'music',
			musicTiers: [
				{ kind: 'lossless', label: '24-bit', minBitDepth: 24 },
				{ kind: 'lossless', label: 'Lossless' }
			],
			musicUpgradeUntil: 0
		})
		.run();
	db.insert(schema.downloadClients)
		.values({
			id: 'client-1',
			name: 'Client',
			implementation: 'sabnzbd',
			host: 'localhost',
			port: 8080,
			downloadPathLocal: join(base, 'complete')
		})
		.run();
	db.insert(schema.rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(base, 'library'), mediaType: 'music' })
		.run();
	db.insert(schema.mediaItems)
		.values({ id: 'item-1', kind: 'album', title: 'Glass Harbour' })
		.run();
	db.insert(schema.artists).values({ id: 'artist-1', name: 'The Paper Lanterns' }).run();
	db.insert(schema.albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: 'Glass Harbour',
			rootFolderId: 'root-1',
			qualityProfileId: 'hires'
		})
		.run();
});

afterEach(() => rm(base, { recursive: true, force: true }));
afterAll(() => {
	vi.unstubAllGlobals();
	destroyTestDb(testDb);
});

/** The tracks get the ids "1-1", "1-2" and so on, by disc and number. */
function albumOf(discs: string[][]) {
	for (const [disc, titles] of discs.entries()) {
		for (const [index, text] of titles.entries()) {
			// The space keeps a title that begins with a number a title.
			const { title, recording } = song(`${index + 1} ${text}`);
			testDb.db
				.insert(schema.tracks)
				.values({
					id: `${disc + 1}-${index + 1}`,
					albumId: 'album-1',
					title: title!,
					duration: lengthOf(recording),
					discNumber: disc + 1,
					trackNumber: index + 1,
					position: disc * 100 + index
				})
				.run();
		}
	}
}

/** Files named after what is heard, like "01 - Glass Harbour.wav". */
function nameOf({ disc, track, title, recording }: Song): string {
	const number = track === null ? '' : `${String(track).padStart(2, '0')} - `;
	return `${disc === null ? '' : `${disc}-`}${number}${namedByTitle ? title : recording}.wav`;
}

async function write(folder: string, files: string[], bits: 16 | 24): Promise<string[]> {
	await mkdir(folder, { recursive: true });
	const names: string[] = [];
	for (const file of files.map(song)) {
		names.push(nameOf(file));
		await writeFile(join(folder, nameOf(file)), audio(file, bits));
	}
	return names;
}

/** Files that are in the library already, each on the track with its number. */
async function libraryHolds(files: string[], bits: 16 | 24 = 16) {
	const names = await write(albumFolder, files, bits);
	for (const [index, file] of files.map(song).entries()) {
		const trackId = `${file.disc ?? 1}-${file.track}`;
		const track = testDb.db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId)).get();
		testDb.db
			.insert(schema.trackFiles)
			.values({
				albumId: 'album-1',
				trackId: track ? trackId : null,
				relativePath: names[index],
				sizeBytes: audio(file, bits).length,
				format: 'WAVE',
				bitDepth: bits
			})
			.run();
		testDb.db
			.update(schema.tracks)
			.set({ hasFile: true })
			.where(eq(schema.tracks.id, trackId))
			.run();
	}
	testDb.db.update(schema.albums).set({ hasFile: true, path: albumFolder }).run();
}

async function renameInLibrary(from: string, to: string) {
	await rename(join(albumFolder, from), join(albumFolder, to));
	testDb.db
		.update(schema.trackFiles)
		.set({ relativePath: to })
		.where(eq(schema.trackFiles.relativePath, from))
		.run();
}

/** A finished download, imported as the monitor does it. Its files have 24 bits. */
async function importDownload(
	files: string[],
	{
		outputPath = job,
		bits = 24,
		isUpgrade = Boolean(testDb.db.select().from(schema.albums).get()!.hasFile)
	}: { outputPath?: string; bits?: 16 | 24; isUpgrade?: boolean } = {}
): Promise<string> {
	order.names = await write(job, files, bits);
	const id = `queue-${testDb.db.select().from(schema.downloadQueue).all().length + 1}`;
	testDb.db
		.insert(schema.downloadQueue)
		.values({
			id,
			downloadClientId: 'client-1',
			downloadId: id,
			title: RELEASE,
			protocol: 'usenet',
			mediaItemId: 'item-1',
			status: 'completed',
			outputPath,
			isUpgrade
		})
		.run();
	return musicImportService.importFromQueue(id).then(
		({ status }) => status,
		(error: Error) => error.message
	);
}

/** What lies in the album folder, as "track recording", "-" for no track; compared byte by byte. */
async function filed(bits: 16 | 24): Promise<string[]> {
	const rows = testDb.db.select().from(schema.trackFiles).all();
	const files: string[] = [];
	for (const name of await readdir(albumFolder)) {
		// A link to a file that is gone has no content.
		const content = await readFile(join(albumFolder, name)).catch(() => null);
		const heard = written.find(({ bytes }) => content && bytes.equals(content));
		const row = rows.find(({ relativePath }) => relativePath === name);
		if (heard && heard.bits !== bits) continue;
		files.push(`${row ? (row.trackId ?? '-') : 'no row'} ${heard?.recording ?? `? ${name}`}`);
	}
	return files.sort();
}

/** The tracks that are shown as present. */
const owned = () =>
	testDb.db
		.select()
		.from(schema.tracks)
		.where(eq(schema.tracks.hasFile, true))
		.all()
		.map(({ id }) => id)
		.sort();

/** The length that the catalogue has for a track. */
function trackLasts(id: string, seconds: number | null) {
	testDb.db.update(schema.tracks).set({ duration: seconds }).where(eq(schema.tracks.id, id)).run();
}

const TRACKS = ['Opening Bell', 'Paper Boats', 'Glass Harbour'];

/** The files of an album in its own order: "1 Opening Bell", or "2-1 Opening Bell" with more discs. */
const tracksOf = (album: string[][]) =>
	album.flatMap((titles, disc) =>
		titles.map((title, index) => `${album.length > 1 ? `${disc + 1}-` : ''}${index + 1} ${title}`)
	);

/** Downloads whose numbers, titles or both are not those of the album. */
const SHAPES: Array<{
	name: string;
	/** The titles per disc; TRACKS on one disc when left out. */
	album?: string[][];
	/** The files of the album; one per track when left out. */
	library?: string[];
	download: string[];
	/** Where the files of the download are when all of `library` was there; none when refused. */
	upgraded: string[];
	/** Where they are when the album had no file. */
	imported: string[];
}> = [
	{
		name: 'single of the title song, number 1',
		download: ['1 Glass Harbour'],
		upgraded: [],
		imported: ['1-3 Glass Harbour']
	},
	{
		name: 'single "(Part 2)", number 1',
		album: [['Opening Bell', 'Paper Boats', 'Glass Harbour (Part 1)', 'Glass Harbour (Part 2)']],
		download: ['1 Glass Harbour (Part 2)'],
		upgraded: [],
		imported: ['1-4 Glass Harbour (Part 2)']
	},
	{
		name: 'single "Interlude", number 1, title on two tracks',
		album: [
			['Opening Bell', 'Interlude [Interlude A]', 'Interlude [Interlude B]', 'Glass Harbour']
		],
		download: ['1 Interlude [Interlude A]'],
		upgraded: [],
		imported: ['1-1 Interlude A']
	},
	{
		name: 'two Interludes, other order, numbers free',
		album: [
			['Interlude [Interlude A]', 'Opening Bell', 'Interlude [Interlude B]', 'Glass Harbour']
		],
		download: [
			'1 Opening Bell',
			'2 Interlude [Interlude A]',
			'3 Glass Harbour',
			'4 Interlude [Interlude B]'
		],
		upgraded: [],
		imported: ['1-1 Opening Bell', '1-2 Interlude A', '1-3 Glass Harbour', '1-4 Interlude B']
	},
	{
		name: 'two Interludes, intro first',
		album: [
			['Interlude [Interlude A]', 'Opening Bell', 'Interlude [Interlude B]', 'Glass Harbour']
		],
		download: [
			'1 Harbour Intro',
			'2 Interlude [Interlude A]',
			'3 Opening Bell',
			'4 Interlude [Interlude B]',
			'5 Glass Harbour'
		],
		upgraded: [],
		imported: [
			'- Glass Harbour',
			'1-1 Harbour Intro',
			'1-2 Interlude A',
			'1-3 Opening Bell',
			'1-4 Interlude B'
		]
	},
	{
		name: 'two Interludes, intro first, folder read backwards',
		album: [
			['Interlude [Interlude A]', 'Opening Bell', 'Interlude [Interlude B]', 'Glass Harbour']
		],
		download: [
			'5 Glass Harbour',
			'4 Interlude [Interlude B]',
			'3 Opening Bell',
			'2 Interlude [Interlude A]',
			'1 Harbour Intro'
		],
		upgraded: [],
		imported: [
			'- Glass Harbour',
			'1-1 Harbour Intro',
			'1-2 Interlude A',
			'1-3 Opening Bell',
			'1-4 Interlude B'
		]
	},
	{
		name: 'one Interlude of two, its number taken',
		album: [
			['Interlude [Interlude A]', 'Opening Bell', 'Interlude [Interlude B]', 'Glass Harbour']
		],
		download: ['2 Interlude [Interlude B]', '3 Opening Bell'],
		upgraded: [],
		imported: ['1-2 Interlude B', '1-3 Opening Bell']
	},
	{
		name: 'one Interlude less in the edition',
		album: [
			['Interlude [Interlude A]', 'Opening Bell', 'Interlude [Interlude B]', 'Glass Harbour']
		],
		download: ['1 Interlude [Interlude A]', '2 Glass Harbour', '3 Opening Bell'],
		upgraded: ['1-1 Interlude A'],
		imported: ['1-1 Interlude A', '1-3 Opening Bell', '1-4 Glass Harbour']
	},
	{
		name: '"Low Tide 1, 2" for "Low Tide 12"',
		album: [['Opening Bell', 'Low Tide 12', 'Glass Harbour']],
		download: ['1 Low Tide 1, 2'],
		upgraded: [],
		imported: ['1-1 Low Tide 1, 2']
	},
	{
		name: '"Now Here" for "Nowhere"',
		album: [['Opening Bell', 'Nowhere', 'Glass Harbour']],
		download: ['1 Now Here'],
		upgraded: [],
		imported: ['1-1 Now Here']
	},
	{
		name: '"C#" with number 1 for "C"',
		album: [['Opening Bell', 'C', 'Glass Harbour']],
		download: ['1 C#'],
		upgraded: [],
		imported: ['1-1 C#']
	},
	{
		name: '"C#" with number 2 for "C"',
		album: [['Opening Bell', 'C', 'Glass Harbour']],
		download: ['2 C#'],
		upgraded: ['1-2 C#'],
		imported: ['1-2 C#']
	},
	{
		name: '"パス" for "バス"',
		album: [['Opening Bell', 'バス', 'Glass Harbour']],
		download: ['1 パス'],
		upgraded: [],
		imported: ['1-1 パス']
	},
	{
		name: '"दिल" for "दाल"',
		album: [['Opening Bell', 'दाल', 'Glass Harbour']],
		download: ['1 दिल'],
		upgraded: [],
		imported: ['1-1 दिल']
	},
	{
		name: '"(Live)" with number 3, plain title with number 1',
		download: ['3 Glass Harbour (Live)', '1 Glass Harbour'],
		upgraded: ['1-3 Glass Harbour (Live)'],
		imported: ['1-1 Glass Harbour', '1-3 Glass Harbour (Live)']
	},
	{
		name: 'two files numbered 1, the second another song',
		download: ['1 Glass Harbour', '1 Harbour Demo'],
		upgraded: [],
		imported: ['- Harbour Demo', '1-3 Glass Harbour']
	},
	{
		name: 'two files numbered 1, the library file of track 1 untagged',
		library: ['1 [Opening Bell]', '2 Paper Boats', '3 Glass Harbour'],
		download: ['1 Glass Harbour', '1 Harbour Demo'],
		upgraded: [],
		imported: ['- Harbour Demo', '1-3 Glass Harbour']
	},
	{
		name: 'two files numbered 1, the second "Opening Bell (Live)"',
		download: ['1 Glass Harbour', '1 Opening Bell (Live)'],
		upgraded: [],
		imported: ['- Opening Bell (Live)', '1-3 Glass Harbour']
	},
	{
		name: 'two files numbered 1, "(Reprise)" in the library',
		library: ['1 Opening Bell (Reprise)', '2 Paper Boats', '3 Glass Harbour'],
		download: ['1 Glass Harbour', '1 Opening Bell'],
		upgraded: [],
		imported: ['- Opening Bell', '1-3 Glass Harbour']
	},
	{
		name: 'fewer files than the album, other order',
		download: ['1 Paper Boats', '2 Opening Bell'],
		upgraded: [],
		imported: ['1-1 Paper Boats', '1-2 Opening Bell']
	},
	{
		name: 'more files than the album, other order',
		download: ['1 Paper Boats', '2 Glass Harbour', '3 Opening Bell', '4 Harbour Demo'],
		upgraded: [],
		imported: ['- Harbour Demo', '1-1 Paper Boats', '1-2 Glass Harbour', '1-3 Opening Bell']
	},
	{
		name: 'two songs swapped, whole album',
		download: ['1 Opening Bell', '2 Glass Harbour', '3 Paper Boats'],
		upgraded: ['1-1 Opening Bell'],
		imported: ['1-1 Opening Bell', '1-2 Glass Harbour', '1-3 Paper Boats']
	},
	{
		name: 'disc 2 alone, no disc tags, Intro on both discs',
		album: [
			['Intro [Intro A]', 'Opening Bell'],
			['Intro [Intro B]', 'Copper Finch']
		],
		download: ['1 Intro [Intro B]', '2 Copper Finch'],
		upgraded: ['1-1 Intro B'],
		imported: ['1-1 Intro B', '2-2 Copper Finch']
	},
	{
		name: 'live disc 2 alone, disc tags',
		album: [
			['Opening Bell', 'Paper Boats', 'Glass Harbour'],
			['Opening Bell (Live)', 'Paper Boats (Live)', 'Glass Harbour (Live)']
		],
		download: [
			'2-1 Glass Harbour [Glass Harbour (Live)]',
			'2-2 Opening Bell [Opening Bell (Live)]',
			'2-3 Paper Boats [Paper Boats (Live)]'
		],
		upgraded: [],
		imported: ['2-1 Glass Harbour (Live)', '2-2 Opening Bell (Live)', '2-3 Paper Boats (Live)']
	},
	{
		name: 'both discs, disc 2 read first',
		album: [
			['Opening Bell', 'Paper Boats', 'Glass Harbour'],
			['Opening Bell (Live)', 'Paper Boats (Live)', 'Glass Harbour (Live)']
		],
		download: [
			'2-1 Glass Harbour [Glass Harbour (Live)]',
			'2-2 Opening Bell [Opening Bell (Live)]',
			'2-3 Paper Boats [Paper Boats (Live)]',
			'1-1 Harbour Intro',
			'1-2 Opening Bell',
			'1-3 Paper Boats',
			'1-4 Glass Harbour'
		],
		upgraded: [],
		imported: [
			'- Glass Harbour',
			'1-1 Harbour Intro',
			'1-2 Opening Bell',
			'1-3 Paper Boats',
			'2-1 Glass Harbour (Live)',
			'2-2 Opening Bell (Live)',
			'2-3 Paper Boats (Live)'
		]
	},
	{
		name: 'both discs, disc 1 read first',
		album: [
			['Opening Bell', 'Paper Boats', 'Glass Harbour'],
			['Opening Bell (Live)', 'Paper Boats (Live)', 'Glass Harbour (Live)']
		],
		download: [
			'1-1 Harbour Intro',
			'1-2 Opening Bell',
			'1-3 Paper Boats',
			'1-4 Glass Harbour',
			'2-1 Glass Harbour [Glass Harbour (Live)]',
			'2-2 Opening Bell [Opening Bell (Live)]',
			'2-3 Paper Boats [Paper Boats (Live)]'
		],
		upgraded: [],
		imported: [
			'- Glass Harbour',
			'1-1 Harbour Intro',
			'1-2 Opening Bell',
			'1-3 Paper Boats',
			'2-1 Glass Harbour (Live)',
			'2-2 Opening Bell (Live)',
			'2-3 Paper Boats (Live)'
		]
	},
	{
		name: 'demo on disc 2, disc 2 alone',
		album: [
			['Opening Bell', 'Paper Boats', 'Glass Harbour'],
			['Copper Finch', 'Glass Harbour (Demo)']
		],
		download: ['2-1 Glass Harbour [Glass Harbour (Demo)]'],
		upgraded: [],
		imported: ['2-1 Glass Harbour (Demo)']
	},
	{
		name: 'demo on disc 2, both discs, disc 1 in album order',
		album: [
			['Opening Bell', 'Paper Boats', 'Glass Harbour'],
			['Copper Finch', 'Glass Harbour (Demo)']
		],
		download: [
			'1-1 Opening Bell',
			'1-2 Paper Boats',
			'1-3 Glass Harbour',
			'2-1 Glass Harbour [Glass Harbour (Demo)]'
		],
		upgraded: ['1-1 Opening Bell', '1-2 Paper Boats', '1-3 Glass Harbour'],
		imported: [
			'1-1 Opening Bell',
			'1-2 Paper Boats',
			'1-3 Glass Harbour',
			'2-1 Glass Harbour (Demo)'
		]
	},
	{
		name: 'one-disc album, deluxe, disc 1 in album order',
		download: [
			'1-1 Opening Bell',
			'1-2 Paper Boats',
			'1-3 Glass Harbour',
			'2-1 Glass Harbour [Glass Harbour (Live)]',
			'2-2 Opening Bell [Opening Bell (Live)]',
			'2-3 Paper Boats [Paper Boats (Live)]'
		],
		upgraded: ['1-1 Opening Bell', '1-2 Paper Boats', '1-3 Glass Harbour'],
		imported: [
			'- Glass Harbour (Live)',
			'- Opening Bell (Live)',
			'- Paper Boats (Live)',
			'1-1 Opening Bell',
			'1-2 Paper Boats',
			'1-3 Glass Harbour'
		]
	},
	{
		name: 'one-disc album, deluxe, intro first, disc 2 read first',
		download: [
			'2-1 Glass Harbour [Glass Harbour (Live)]',
			'2-2 Opening Bell [Opening Bell (Live)]',
			'2-3 Paper Boats [Paper Boats (Live)]',
			'1-1 Harbour Intro',
			'1-2 Opening Bell',
			'1-3 Paper Boats',
			'1-4 Glass Harbour'
		],
		upgraded: [],
		imported: [
			'- Glass Harbour',
			'- Glass Harbour (Live)',
			'- Opening Bell (Live)',
			'- Paper Boats (Live)',
			'1-1 Harbour Intro',
			'1-2 Opening Bell',
			'1-3 Paper Boats'
		]
	},
	{
		name: 'one-disc album, only the live disc 2',
		download: [
			'2-1 Opening Bell [Opening Bell (Live)]',
			'2-2 Glass Harbour [Glass Harbour (Live)]'
		],
		upgraded: ['1-1 Opening Bell (Live)', '1-3 Glass Harbour (Live)'],
		imported: ['1-1 Opening Bell (Live)', '1-3 Glass Harbour (Live)']
	},
	{
		name: 'title tag of another song of the album',
		download: ['1 Glass Harbour [Opening Bell]'],
		upgraded: [],
		imported: ['1-1 Opening Bell']
	},
	{
		name: 'titles of two files swapped by the tagger',
		download: ['1 Opening Bell', '2 Glass Harbour [Paper Boats]', '3 Paper Boats [Glass Harbour]'],
		upgraded: ['1-1 Opening Bell'],
		imported: ['1-1 Opening Bell', '1-2 Paper Boats', '1-3 Glass Harbour']
	},
	{
		name: 'titles shifted by one',
		download: [
			'1 Paper Boats [Opening Bell]',
			'2 Glass Harbour [Paper Boats]',
			'3 Opening Bell [Glass Harbour]'
		],
		upgraded: [],
		imported: ['1-1 Opening Bell', '1-2 Paper Boats', '1-3 Glass Harbour']
	},
	{
		name: 'live album, other order, plain titles',
		download: [
			'1 Glass Harbour [Glass Harbour (Live)]',
			'2 Opening Bell [Opening Bell (Live)]',
			'3 Paper Boats [Paper Boats (Live)]'
		],
		upgraded: [],
		imported: ['1-1 Glass Harbour (Live)', '1-2 Opening Bell (Live)', '1-3 Paper Boats (Live)']
	},
	{
		name: 'live album, album order, plain titles',
		download: [
			'1 Opening Bell [Opening Bell (Live)]',
			'2 Paper Boats [Paper Boats (Live)]',
			'3 Glass Harbour [Glass Harbour (Live)]'
		],
		upgraded: ['1-1 Opening Bell (Live)', '1-2 Paper Boats (Live)', '1-3 Glass Harbour (Live)'],
		imported: ['1-1 Opening Bell (Live)', '1-2 Paper Boats (Live)', '1-3 Glass Harbour (Live)']
	},
	{
		name: 'live album in the library, studio album in another order',
		library: [
			'1 Opening Bell [Opening Bell (Live)]',
			'2 Paper Boats [Paper Boats (Live)]',
			'3 Glass Harbour [Glass Harbour (Live)]'
		],
		download: ['1 Glass Harbour', '2 Opening Bell', '3 Paper Boats'],
		upgraded: [],
		imported: ['1-1 Glass Harbour', '1-2 Opening Bell', '1-3 Paper Boats']
	},
	{
		name: 'remix single with the plain title',
		download: ['1 Glass Harbour [Glass Harbour (Remix)]'],
		upgraded: [],
		imported: ['1-1 Glass Harbour (Remix)']
	},
	{
		name: 'radio edit and album version, both plain',
		download: ['1 Glass Harbour [Glass Harbour (Radio Edit)]', '2 Glass Harbour'],
		upgraded: [],
		imported: ['1-1 Glass Harbour (Radio Edit)', '1-3 Glass Harbour']
	},
	{
		name: 'radio edit plain, "(Album Version)" second',
		download: [
			'1 Glass Harbour [Glass Harbour (Radio Edit)]',
			'2 Glass Harbour (Album Version) [Glass Harbour]'
		],
		upgraded: [],
		imported: ['1-1 Glass Harbour (Radio Edit)', '1-2 Glass Harbour']
	},
	{
		name: '"(Radio Edit)" and the plain album version',
		download: ['1 Glass Harbour (Radio Edit)', '2 Glass Harbour'],
		upgraded: [],
		imported: ['1-1 Glass Harbour (Radio Edit)', '1-3 Glass Harbour']
	},
	{
		name: 'EP with right numbers, notes without brackets',
		album: [['Glass Harbour', 'Glass Harbour - Radio Edit', 'Paper Boats']],
		download: [
			'1 Glass Harbour - Album Version [Glass Harbour]',
			'2 Glass Harbour [Glass Harbour - Radio Edit]',
			'3 Paper Boats'
		],
		upgraded: ['1-3 Paper Boats'],
		imported: ['1-1 Glass Harbour', '1-2 Glass Harbour - Radio Edit', '1-3 Paper Boats']
	},
	{
		name: 'untagged library file on the wrong track',
		library: ['1 Opening Bell', '2 Paper Boats', '3 [Harbour Demo]'],
		download: ['1 Glass Harbour'],
		upgraded: [],
		imported: ['1-3 Glass Harbour']
	},
	{
		name: 'untagged library in another order',
		library: ['1 [Opening Bell]', '2 [Glass Harbour]', '3 [Paper Boats]'],
		download: ['1 Glass Harbour'],
		upgraded: [],
		imported: ['1-3 Glass Harbour']
	},
	{
		name: 'Reprise and plain song linked crosswise',
		album: [['Opening Bell', 'Glass Harbour', 'Glass Harbour (Reprise)']],
		library: ['1 Opening Bell', '2 Glass Harbour (Reprise)', '3 Glass Harbour'],
		download: ['1 Glass Harbour'],
		upgraded: [],
		imported: ['1-2 Glass Harbour']
	},
	{
		name: '"(Live)" file on the plain track',
		library: ['1 Opening Bell', '2 Paper Boats', '3 Glass Harbour (Live)'],
		download: ['1 Glass Harbour'],
		upgraded: [],
		imported: ['1-3 Glass Harbour']
	},
	{
		name: 'only one track "Untitled", single "Untitled"',
		album: [['Opening Bell', 'Untitled [Paper Boats]', 'Glass Harbour']],
		download: ['1 Untitled [Harbour Demo]'],
		upgraded: [],
		imported: ['1-1 Harbour Demo']
	},
	{
		name: '"Intro" of another record',
		album: [['Opening Bell', 'Intro [Harbour Intro]', 'Glass Harbour']],
		download: ['1 Intro [Harbour Demo]'],
		upgraded: [],
		imported: ['1-1 Harbour Demo']
	},
	{
		name: 'all track titles placeholders in the database',
		album: [['Track 1 [Opening Bell]', 'Track 2 [Paper Boats]', 'Track 3 [Glass Harbour]']],
		library: ['1 Opening Bell', '2 Paper Boats', '3 Glass Harbour'],
		download: ['1 Glass Harbour'],
		upgraded: [],
		imported: ['1-1 Glass Harbour']
	},
	{
		name: 'three tracks "Untitled", same order',
		album: [['Untitled [Opening Bell]', 'Untitled [Paper Boats]', 'Untitled [Glass Harbour]']],
		download: [
			'1 Untitled [Opening Bell]',
			'2 Untitled [Paper Boats]',
			'3 Untitled [Glass Harbour]'
		],
		upgraded: ['1-1 Opening Bell', '1-2 Paper Boats', '1-3 Glass Harbour'],
		imported: ['1-1 Opening Bell', '1-2 Paper Boats', '1-3 Glass Harbour']
	},
	{
		name: 'title "7"',
		album: [['Opening Bell', 'Paper Boats', '7']],
		download: ['1 7'],
		upgraded: [],
		imported: ['1-3 7']
	},
	{
		name: 'intro first, the intro untagged',
		download: ['1 [Harbour Intro]', '2 Opening Bell', '3 Paper Boats', '4 Glass Harbour'],
		upgraded: ['1-1 Harbour Intro'],
		imported: ['- Glass Harbour', '1-1 Harbour Intro', '1-2 Opening Bell', '1-3 Paper Boats']
	},
	{
		name: 'library of the intro edition, same edition better',
		library: ['1 Harbour Intro', '2 Opening Bell', '3 Paper Boats'],
		download: ['1 Harbour Intro', '2 Opening Bell', '3 Paper Boats', '4 Glass Harbour'],
		upgraded: ['1-1 Harbour Intro', '1-2 Opening Bell', '1-3 Paper Boats'],
		imported: ['- Glass Harbour', '1-1 Harbour Intro', '1-2 Opening Bell', '1-3 Paper Boats']
	}
];

describe('an album that is complete', () => {
	// What the numbers give. No title changes any of it, better or not.
	it.each(SHAPES)('keeps every file that an upgrade does not replace: $name', async (shape) => {
		const album = shape.album ?? [TRACKS];
		const library = shape.library ?? tracksOf(album);
		albumOf(album);
		await libraryHolds(library);
		const before = await filed(16);

		const status = await importDownload(shape.download);

		expect(await filed(24)).toEqual(shape.upgraded);
		expect(status).toBe(shape.upgraded.length === 0 ? OTHER_SONGS : 'imported');
		const replaced = shape.upgraded.map((file) => file.split(' ')[0]);
		expect(await filed(16)).toEqual(
			before.filter((file) => !replaced.includes(file.split(' ')[0]))
		);
	});

	it('keeps the file of the song when that is as good as the single', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Opening Bell', '2 Paper Boats']);
		await libraryHolds(['3 Glass Harbour'], 24);

		expect(await importDownload(['1 Glass Harbour'])).toBe(OTHER_SONGS);

		expect(await filed(24)).toEqual(['1-3 Glass Harbour']);
		expect(await filed(16)).toEqual(['1-1 Opening Bell', '1-2 Paper Boats']);
	});
});

describe('an album without files', () => {
	it.each(SHAPES)('gets every file of a download: $name', async (shape) => {
		albumOf(shape.album ?? [TRACKS]);

		expect(await importDownload(shape.download)).toBe('imported');

		expect(await filed(24)).toEqual(shape.imported);
	});
});

describe('a single with the number 1', () => {
	const SINGLE = ['1 Glass Harbour'];
	it('is filed under the track its title names, with the name of that track', async () => {
		albumOf([TRACKS]);

		expect(await importDownload(SINGLE)).toBe('imported');

		expect(await filed(24)).toEqual(['1-3 Glass Harbour']);
		expect(await readdir(albumFolder)).toEqual(['03 - Glass Harbour.wav']);
		expect(owned()).toEqual(['1-3']);
	});

	it('fills the track that the album lacks, and replaces nothing', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Opening Bell', '2 Paper Boats']);

		expect(await importDownload(SINGLE)).toBe('imported');

		expect(await filed(24)).toEqual(['1-3 Glass Harbour']);
		expect(await filed(16)).toEqual(['1-1 Opening Bell', '1-2 Paper Boats']);
		expect(owned()).toEqual(['1-1', '1-2', '1-3']);
	});

	it('fills that track beside a file that the same upgrade replaces', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Opening Bell', '2 Paper Boats']);

		expect(await importDownload(['1 Glass Harbour', '2 Paper Boats'])).toBe('imported');

		expect(await filed(24)).toEqual(['1-2 Paper Boats', '1-3 Glass Harbour']);
		expect(await filed(16)).toEqual(['1-1 Opening Bell']);
	});

	it('counts as matched when the album has no track with its number', async () => {
		albumOf([['Opening Bell', 'Ø']]);
		await write(job, ['9 Ø'], 24);

		expect(await musicImportService.importFolder('album-1', job)).toMatchObject({
			tracksMatched: 1,
			unmatchedFiles: [],
			importedFiles: [{ trackId: '1-2' }]
		});
	});

	it('goes there also when the library has that song without a track', async () => {
		albumOf([['Opening Bell', 'Ø']]);
		await libraryHolds(['9 Ø']);

		await importDownload(['9 Ø'], { isUpgrade: false });

		expect(await filed(24)).toEqual(['1-2 Ø']);
		expect(await filed(16)).toEqual(['- Ø']);
	});

	it.each([
		{ track: "Talvé Morière, Don't Wait!", title: 'TALVE MORIERE - DON’T WAIT' },
		{ track: 'Talve Moriere', title: 'Talvé Morière' },
		{ track: 'Glass Harbour (Live)', title: 'Glass Harbour - Live' },
		{ track: 'ガラスの港', title: 'ガラスの港' }
	])('is known when the album spells "$title" as "$track"', async ({ track, title }) => {
		albumOf([['Opening Bell', track]]);

		await importDownload([`1 ${title} [${track}]`]);

		expect(await filed(24)).toEqual([`1-2 ${track}`]);
	});

	it.each([
		{ download: '1 Night Ferry', on: '2-2' },
		{ download: '2-1 Night Ferry', on: '2-2' },
		// It says that it is on the first disc, where no track has its title.
		{ download: '1-1 Night Ferry', on: '1-1' }
	])('goes by its disc tag where it has one: $download', async ({ download, on }) => {
		albumOf([TRACKS, ['Copper Finch', 'Night Ferry']]);

		await importDownload([download]);

		expect(await filed(24)).toEqual([`${on} Night Ferry`]);
	});

	it('is known when it is one file with the name of the release', async () => {
		albumOf([TRACKS]);
		await mkdir(job, { recursive: true });
		const file = join(job, `${RELEASE}.wav`);
		await writeFile(file, audio(song('1 Glass Harbour'), 24));

		expect(await importDownload([], { outputPath: file })).toBe('imported');

		expect(await filed(24)).toEqual(['1-3 Glass Harbour']);
	});

	it('is left where it is by a scan, on the track its title names', async () => {
		albumOf([TRACKS]);
		await write(albumFolder, SINGLE, 24);

		await musicImportService.adoptFolder('album-1', albumFolder);

		expect(await filed(24)).toEqual(['1-3 Glass Harbour']);
		expect(await readdir(albumFolder)).toEqual(['01 - Glass Harbour.wav']);
	});

	it('is imported once when the same download is imported again', async () => {
		albumOf([TRACKS]);
		await importDownload(SINGLE);
		await write(job, SINGLE, 24);

		await musicImportService.importFolder('album-1', job);

		expect(await filed(24)).toEqual(['1-3 Glass Harbour']);
	});

	it('is shown on the same track by the preview of the folder', async () => {
		albumOf([TRACKS]);
		await write(job, SINGLE, 24);

		const { importedFiles } = await musicImportService.importFolder('album-1', job, {
			dryRun: true
		});

		expect(importedFiles).toMatchObject([
			{ relativePath: '03 - Glass Harbour.wav', trackId: '1-3' }
		]);
	});
});

describe('a folder with several files that belong to other tracks', () => {
	it('moves each of them, and a second import of the folder changes nothing', async () => {
		albumOf([[...TRACKS, 'Copper Finch', 'Night Quay', 'Tin Lantern']]);
		lengths.set('Copper Finch (Reissue)', lengthOf('Copper Finch') + 1);
		await libraryHolds(['4 Copper Finch'], 24);
		namedByTitle = true;
		const files = [
			'1 Copper Finch [Copper Finch (Reissue)]',
			'2 Night Quay',
			'3 Tin Lantern',
			'9 Harbour Demo'
		];
		order.names = await write(job, files, 24);

		for (const time of ['first import', 'second import']) {
			const { unmatchedFiles } = await musicImportService.importFolder('album-1', job);

			expect(unmatchedFiles, time).toEqual(['09 - Harbour Demo.wav']);
			expect(await filed(24), time).toEqual([
				'- Harbour Demo',
				'1-1 Copper Finch (Reissue)',
				'1-4 Copper Finch',
				'1-5 Night Quay',
				'1-6 Tin Lantern'
			]);
		}
	});
});

/** The song of the library once more, from another release and a second longer. */
const REISSUE = '1 Glass Harbour [Glass Harbour (Reissue)]';

describe('a single of a song that the library has already', () => {
	beforeEach(() => {
		albumOf([TRACKS]);
		lengths.set('Glass Harbour (Reissue)', lengthOf('Glass Harbour') + 1);
		namedByTitle = true;
	});

	// What the number gives. A title moves no file to a track that has one, and it
	// takes none off its number then: the file can be right there after all.
	it('goes by its number when it is better, also beside a single that was moved', async () => {
		expect(await importDownload(['1 Glass Harbour'], { bits: 16 })).toBe('imported');
		expect(await filed(16)).toEqual(['1-3 Glass Harbour']);

		expect(await importDownload(['1 Glass Harbour'])).toBe('imported');

		expect(await filed(24)).toEqual(['1-1 Glass Harbour']);
		expect(await filed(16)).toEqual(['1-3 Glass Harbour']);
	});

	it('goes by its number when its folder is imported by hand, and in the preview', async () => {
		await libraryHolds(['3 Glass Harbour'], 24);
		await write(job, [REISSUE], 24);

		const preview = await musicImportService.importFolder('album-1', job, { dryRun: true });
		const result = await musicImportService.importFolder('album-1', job);

		expect(result).toMatchObject({
			tracksMatched: 1,
			unmatchedFiles: [],
			importedFiles: [{ relativePath: '01 - Opening Bell.wav', trackId: '1-1' }]
		});
		expect(result).toEqual(preview);
		expect(await filed(24)).toEqual(['1-1 Glass Harbour (Reissue)', '1-3 Glass Harbour']);
	});

	it('is imported when the file in the library has its name', async () => {
		await libraryHolds(['3 Glass Harbour'], 24);
		await renameInLibrary('03 - Glass Harbour.wav', '01 - Glass Harbour.wav');

		expect(await importDownload([REISSUE], { isUpgrade: false })).toBe('imported');

		expect(await filed(24)).toEqual(['1-1 Glass Harbour (Reissue)', '1-3 Glass Harbour']);
	});

	it('is on a track of an album that had only stream shortcuts', async () => {
		await mkdir(albumFolder, { recursive: true });
		for (const track of [2, 3]) {
			const name = `0${track} - ${TRACKS[track - 1]}.strm`;
			await writeFile(join(albumFolder, name), 'http://localhost/stream');
			testDb.db
				.insert(schema.trackFiles)
				.values({ albumId: 'album-1', trackId: `1-${track}`, relativePath: name })
				.run();
		}
		testDb.db.update(schema.albums).set({ path: albumFolder }).run();

		expect(await importDownload(['1 Glass Harbour'])).toBe('imported');

		// The import takes the shortcuts out, so this file is all that the album has.
		expect(await filed(24)).toEqual(['1-1 Glass Harbour']);
	});

	it('adds nothing when it is one of the two files of that track', async () => {
		await write(albumFolder, ['1 Glass Harbour', REISSUE.replace('1', '3')], 24);
		await musicImportService.adoptFolder('album-1', albumFolder, {
			only: new Set([join(albumFolder, '03 - Glass Harbour.wav')])
		});
		testDb.db
			.insert(schema.trackFiles)
			.values({ albumId: 'album-1', trackId: '1-3', relativePath: '01 - Glass Harbour.wav' })
			.run();
		await write(job, ['1 Glass Harbour'], 24);

		await musicImportService.importFolder('album-1', job);

		expect(await filed(24)).toEqual(['1-3 Glass Harbour', '1-3 Glass Harbour (Reissue)']);
	});
});

describe('a file stays on the track with its number', () => {
	const FIVE = [...TRACKS, 'Copper Finch', 'Night Quay'];
	// Every title is that of the next song, and the last song is not in the download.
	const EARLY = [
		'1 Paper Boats [Opening Bell]',
		'2 Glass Harbour [Paper Boats]',
		'3 Copper Finch [Glass Harbour]',
		'4 Night Quay [Copper Finch]'
	];
	const SONGS = ['1-1 Opening Bell', '1-2 Paper Boats', '1-3 Glass Harbour', '1-4 Copper Finch'];

	it('when its track has no length, and its wrong title names one that is as long', async () => {
		albumOf([FIVE]);
		trackLasts('1-4', null);
		trackLasts('1-5', lengthOf('Copper Finch') + 4);
		namedByTitle = true;

		await importDownload(EARLY);

		expect(await filed(24)).toEqual(SONGS);
	});

	it.each([
		{ album: 'an album without files', library: [], added: SONGS },
		{ album: 'an album that lacks the song', library: SONGS.slice(0, 3), added: SONGS.slice(3) }
	])('when both tracks are nearly as long as the file, in $album', async ({ library, added }) => {
		albumOf([FIVE]);
		trackLasts('1-4', lengthOf('Copper Finch') - 2);
		trackLasts('1-5', lengthOf('Copper Finch') + 1);
		if (library.length > 0) await libraryHolds(library.map((file) => file.slice(2)));
		namedByTitle = true;

		expect(await importDownload(EARLY)).toBe('imported');

		expect(await filed(24)).toEqual(added);
		expect(await filed(16)).toEqual(library);
	});

	it.each([
		{ what: 'a better release', download: EARLY, bits: 24 as const },
		{ what: 'a release as good as the library', download: EARLY, bits: 16 as const },
		{ what: 'a better file of this song alone', download: EARLY.slice(3), bits: 24 as const },
		{
			what: 'a file of this song alone, with the name of one in the library',
			download: EARLY.slice(3),
			bits: 16 as const,
			nameOfFive: '04 - Night Quay.wav'
		}
	])(
		'when the track its wrong title names has a file: $what',
		async ({ download, bits, nameOfFive = '05 - Night Quay.wav' }) => {
			albumOf([FIVE]);
			// Its own track has another length, and that of the next song fits.
			trackLasts('1-4', lengthOf('Copper Finch') + 18);
			trackLasts('1-5', lengthOf('Copper Finch') + 12);
			const library = ['1 Opening Bell', '2 Paper Boats', '3 Glass Harbour', '5 Night Quay'];
			await libraryHolds(library);
			await renameInLibrary('05 - Night Quay.wav', nameOfFive);
			namedByTitle = true;

			expect(await importDownload(download, { bits, isUpgrade: bits === 24 })).toBe('imported');

			expect(await filed(bits)).toContain('1-4 Copper Finch');
			expect(await filed(16)).toEqual(expect.arrayContaining(library.map((file) => `1-${file}`)));
		}
	);

	it.each([
		{ album: 'an album without files', library: [], live: ['1-1 Glass Harbour (Live)'] },
		{
			album: 'an album with the other songs',
			library: ['1 Opening Bell', '2 Paper Boats'],
			live: []
		}
	])(
		'when it is as long as the live version that is on the album too, in $album',
		async ({ library, live }) => {
			albumOf([[...TRACKS, 'Glass Harbour (Live)']]);
			lengths.set('Glass Harbour (Live)', lengthOf('Glass Harbour') - 8);
			trackLasts('1-4', lengthOf('Glass Harbour (Live)'));
			if (library.length > 0) await libraryHolds(library);
			namedByTitle = true;

			await importDownload(['1 Glass Harbour [Glass Harbour (Live)]']);

			expect(await filed(24)).toEqual(live);
		}
	);

	it.each([
		{ album: 'an album without files', library: [], single: ['1-1 Glass Harbour'] },
		{
			album: 'an album that lacks the song',
			library: ['1 Opening Bell', '2 Paper Boats'],
			single: numbersPastBrokenLink ? ['1-3 Glass Harbour'] : []
		}
	])(
		'when a link to a file that is gone has its new name, in $album',
		async ({ library, single }) => {
			albumOf([TRACKS]);
			await mkdir(albumFolder, { recursive: true });
			if (library.length > 0) await libraryHolds(library);
			const link = join(albumFolder, '03 - Glass Harbour.wav');
			await symlink(join(base, 'gone.wav'), link);

			await importDownload(['1 Glass Harbour']);

			expect(await filed(24)).toEqual([...single, 'no row ? 03 - Glass Harbour.wav']);
			expect(await readlink(link)).toBe(join(base, 'gone.wav'));
		}
	);

	it('or without a track when no track has its number and a link has its new name', async () => {
		albumOf([['Opening Bell', 'Ø']]);
		await mkdir(albumFolder, { recursive: true });
		await symlink(join(base, 'gone.wav'), join(albumFolder, '02 - Ø.wav'));

		await importDownload(['9 Ø']);

		expect(await filed(24)).toEqual(['- Ø', 'no row ? 02 - Ø.wav']);
	});

	it('when an upgrade would number its new name and a link has that one', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Opening Bell', '2 Paper Boats']);
		await writeFile(join(albumFolder, '03 - Glass Harbour.wav'), 'a file of the user');
		const link = join(albumFolder, '03 - Glass Harbour (2).wav');
		await symlink(join(base, 'gone.wav'), link);

		expect(await importDownload(['1 Glass Harbour'])).toBe(
			numbersPastBrokenLink ? 'imported' : OTHER_SONGS
		);

		expect(await readlink(link)).toBe(join(base, 'gone.wav'));
	});

	it('but moves in an upgrade beside a file that has its new name', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Opening Bell', '2 Paper Boats']);
		const stray = join(albumFolder, '03 - Glass Harbour.wav');
		await writeFile(stray, 'a file of the user');

		expect(await importDownload(['1 Glass Harbour'])).toBe('imported');

		expect(await filed(24)).toEqual(['1-3 Glass Harbour', 'no row ? 03 - Glass Harbour.wav']);
		expect(await readFile(stray, 'utf8')).toBe('a file of the user');
	});

	it('when the file of the track its title names is gone from the disk', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Opening Bell', '2 Paper Boats', '3 Glass Harbour']);
		await rm(join(albumFolder, '03 - Glass Harbour.wav'));

		expect(await importDownload(['1 Glass Harbour'])).toBe(OTHER_SONGS);

		expect(await filed(24)).toEqual([]);
	});

	it('when the length of the tracks is not known', async () => {
		albumOf([TRACKS]);
		testDb.db.update(schema.tracks).set({ duration: null }).run();

		await importDownload(['1 Glass Harbour']);

		expect(await filed(24)).toEqual(['1-1 Glass Harbour']);
	});

	it('when its own length cannot be read', async () => {
		albumOf([TRACKS]);
		await mkdir(job, { recursive: true });
		const name = '01 - Glass Harbour.mp3';
		await writeFile(
			join(job, name),
			Buffer.concat([tag(song('1 Glass Harbour')), Buffer.alloc(70_000)])
		);

		await musicImportService.importFolder('album-1', job);

		expect(testDb.db.select().from(schema.trackFiles).all()).toMatchObject([
			{ trackId: '1-1', duration: null }
		]);
	});

	it('when it cannot be read, even with the title and the length of another track', async () => {
		albumOf([TRACKS]);
		damaged.name = '01 - Glass Harbour.wav';

		await importDownload(['1 Glass Harbour']);

		expect(await filed(24)).toEqual(['1-1 Glass Harbour']);
	});

	it('when it is longer or shorter than the track its title names', async () => {
		albumOf([TRACKS]);

		await importDownload(['1 Glass Harbour [Glass Harbour (Live)]']);

		expect(await filed(24)).toEqual(['1-1 Glass Harbour (Live)']);
	});

	it('when its name says that the title tag is wrong', async () => {
		albumOf([TRACKS]);
		lengths.set('Harbour Demo', lengthOf('Glass Harbour'));

		await importDownload(['1 Glass Harbour [Harbour Demo]']);

		expect(await filed(24)).toEqual(['1-1 Harbour Demo']);
	});

	it('when another file of the download has no title', async () => {
		albumOf([TRACKS]);

		await importDownload(['1 Glass Harbour', '2 [Harbour Demo]']);

		expect(await filed(24)).toEqual(['1-1 Glass Harbour', '1-2 Harbour Demo']);
	});

	it('when that track holds this song already', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Glass Harbour', '2 Paper Boats']);

		await importDownload(['1 Glass Harbour']);

		expect(await filed(24)).toEqual(['1-1 Glass Harbour']);
		expect(await filed(16)).toEqual(['1-2 Paper Boats']);
	});

	it('when one of the two files of that track is this song', async () => {
		albumOf([TRACKS]);
		await libraryHolds(['1 Opening Bell', '1 Glass Harbour', '2 Paper Boats']);

		expect(await importDownload(['1 Glass Harbour'])).toBe(OTHER_SONGS);

		expect(await filed(24)).toEqual([]);
	});

	it.each(['03 - Glass Harbour.wav', '03 - GLASS HARBOUR.wav'])(
		'when another file of the download is called like it would be: %s',
		async (name) => {
			albumOf([TRACKS]);
			await write(job, ['1 Glass Harbour', '9 Harbour Demo'], 24);
			await rename(join(job, '09 - Harbour Demo.wav'), join(job, name));

			await musicImportService.importFolder('album-1', job);

			expect(await filed(24)).toEqual(['- Harbour Demo', '1-1 Glass Harbour']);
		}
	);

	describe('when two files of the download would have one name', () => {
		beforeEach(async () => {
			albumOf([TRACKS]);
			await write(job, ['1 Glass Harbour', '9 Harbour Demo'], 24);
			await rename(join(job, '09 - Harbour Demo.wav'), join(job, '03 - Glass Harbour.wav'));
		});

		it('and the preview shows it there too', async () => {
			const preview = await musicImportService.importFolder('album-1', job, { dryRun: true });
			const { importedFiles } = await musicImportService.importFolder('album-1', job);

			expect(preview.importedFiles).toEqual(importedFiles);
			expect(importedFiles.map(({ trackId }) => trackId).sort()).toEqual(['1-1', null]);
		});

		it('and a preview writes nothing', async () => {
			await musicImportService.importFolder('album-1', job, { dryRun: true });

			expect(await readdir(base)).toEqual(['complete']);
			expect(testDb.db.select().from(schema.trackFiles).all()).toEqual([]);
		});

		it('and an import that moves files leaves none behind', async () => {
			await musicImportService.importFolder('album-1', job, { importMode: 'move' });

			expect(await readdir(job)).toEqual([]);
			expect(await filed(24)).toEqual(['- Harbour Demo', '1-1 Glass Harbour']);
		});
	});

	it.each([
		{ what: 'both its names', bits: 16 as const },
		// As large as the single, but not the same file.
		{ what: 'the name of the track, with the same size', bits: 24 as const }
	])('when files of the library have $what', async ({ bits }) => {
		albumOf([TRACKS]);
		lengths.set('Harbour Lamps', lengthOf('Glass Harbour'));
		await libraryHolds(['8 Night Ferry', '9 Harbour Lamps'], bits);
		const names = { '09 - Harbour Lamps.wav': '03 - Glass Harbour.wav' };
		if (bits === 16) Object.assign(names, { '08 - Night Ferry.wav': '01 - Glass Harbour.wav' });
		for (const [from, to] of Object.entries(names)) await renameInLibrary(from, to);
		await write(job, ['1 Glass Harbour'], 24);

		await musicImportService.importFolder('album-1', job);

		expect([...(await filed(16)), ...(await filed(24))].sort()).toEqual([
			'- Harbour Lamps',
			'- Night Ferry',
			'1-1 Glass Harbour'
		]);
	});

	it('when it is imported on its own from a folder, as the import page does', async () => {
		albumOf([TRACKS]);
		const names = await write(job, ['1 Glass Harbour', '2 Paper Boats'], 24);

		for (const name of names) {
			const options = { onlyFilePath: join(job, name) };
			const preview = await musicImportService.importFolder('album-1', job, {
				...options,
				dryRun: true
			});
			const { importedFiles } = await musicImportService.importFolder('album-1', job, options);
			expect(importedFiles).toEqual(preview.importedFiles);
		}

		expect(await filed(24)).toEqual(['1-1 Glass Harbour', '1-2 Paper Boats']);
	});

	it('when it is matched on its own on the Unmatched page', async () => {
		albumOf([TRACKS]);
		const [name] = await write(albumFolder, ['1 Glass Harbour'], 24);

		await musicImportService.adoptFile('album-1', join(albumFolder, name), {
			rootFolderId: 'root-1'
		});

		expect(await filed(24)).toEqual(['1-1 Glass Harbour']);
	});
});
