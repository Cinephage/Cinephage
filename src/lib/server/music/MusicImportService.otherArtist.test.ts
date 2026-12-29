/**
 * A release with a neutral name can be another act's album of the same title:
 * its files fit the tracklist by their numbers. With the setting on, the tags
 * and titles of a finished download are asked before anything is imported.
 *
 * Real tagged files in real folders, the real importer and settings route, on a
 * test database.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '#lib/server/db/schema.js';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper.js';
import { callHandler } from '../../../test/api-helper.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));
// The tags are read a second time, without the duration, before a refusal.
const secondRead = vi.hoisted(() => ({ fails: false }));
vi.mock('music-metadata', async (importOriginal) => {
	const real = await importOriginal<typeof import('music-metadata')>();
	return {
		...real,
		parseFile: (...args: Parameters<typeof real.parseFile>) =>
			secondRead.fails && !args[1]?.duration
				? Promise.reject(new Error('unreadable'))
				: real.parseFile(...args)
	};
});
// The guard compares POSIX paths, which a temp folder on Windows does not have.
vi.mock('#lib/server/filesystem/path-guard.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	isPathInsideManagedRoot: async () => true,
	isPathAllowed: async () => true
}));

// For the retry of the activity page; no client is asked anything else.
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientInstance: async () => ({ getDownloads: async () => [] })
	})
}));

const { matchesImportError } = await import('#lib/types/activity.js');
const retryRoute = await import('../../../routes/api/queue/[id]/retry/+server.js');
const { musicImportService } = await import('./MusicImportService.js');
const settingsRoute = await import('../../../routes/api/music/settings/+server.js');
const albumImport = await import('../../../routes/api/music/albums/[id]/import/+server.js');

const SETTING = 'music_import_refuse_other_artist';
const ARTIST = 'Paper Lanterns';
const ALBUM = 'Greatest Hits';
const TITLES = ['Glass Harbour', 'Slow Tide', 'Copper Finch'];
const OTHER_TITLES = ['Iron Orchard', 'Velvet Mile', 'Night Ferry'];
const OTHER_ACT = 'The Quorls';
const CYRILLIC_TITLES = ['Стеклянная гавань', 'Тихий прилив', 'Медный зяблик'];

type Tags = Record<string, string | string[]>;

/** A FLAC file with a tag block; what follows is no audio, only size. */
function flac(tags: Tags): Buffer {
	const block = (type: number, body: Buffer) => {
		const header = Buffer.alloc(4);
		header.writeUInt32BE(body.length);
		header[0] = type;
		return Buffer.concat([header, body]);
	};
	const text = (value: string) => {
		const length = Buffer.alloc(4);
		length.writeUInt32LE(Buffer.byteLength(value));
		return Buffer.concat([length, Buffer.from(value)]);
	};
	const streamInfo = Buffer.alloc(34);
	streamInfo.writeUInt16BE(4096, 0);
	streamInfo.writeUInt16BE(4096, 2);
	// 44.1 kHz, two channels, 16 bit and one second of samples.
	streamInfo.writeBigUInt64BE((44_100n << 44n) | (1n << 41n) | (15n << 36n) | 44_100n, 10);
	const comments = Object.entries(tags).flatMap(([key, value]) =>
		[value].flat().map((entry) => text(`${key}=${entry}`))
	);
	const count = Buffer.alloc(4);
	count.writeUInt32LE(comments.length);
	return Buffer.concat([
		Buffer.from('fLaC'),
		block(0, streamInfo),
		block(4 | 0x80, Buffer.concat([text('test'), count, ...comments])),
		Buffer.alloc(80 * 1024, 1)
	]);
}

let base: string;
let download: string;
let albumFolder: string;

beforeEach(async () => {
	secondRead.fails = false;
	clearTestDb(testDb);
	for (const table of [
		schema.blocklist,
		schema.importFailures,
		schema.downloadHistory,
		schema.settings
	]) {
		testDb.db.delete(table).run();
	}
	base = await mkdtemp(join(tmpdir(), 'cinephage-other-artist-'));
	download = join(base, 'downloads', 'music', 'job');
	albumFolder = join(base, 'library', ARTIST, `${ALBUM} (2020)`);
	testDb.db
		.insert(schema.scoringProfiles)
		.values({
			id: 'profile-1',
			name: 'Best first',
			mediaKind: 'music',
			musicTiers: [{ kind: 'lossless', label: 'Lossless' }],
			musicUpgradeUntil: 0
		})
		.run();
	testDb.db
		.insert(schema.rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(base, 'library'), mediaType: 'music' })
		.run();
	testDb.db.insert(schema.artists).values({ id: 'artist-1', name: ARTIST }).run();
	testDb.db.insert(schema.mediaItems).values({ id: 'item-1', kind: 'album', title: ALBUM }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album-1',
			mediaItemId: 'item-1',
			artistId: 'artist-1',
			title: ALBUM,
			year: 2020,
			rootFolderId: 'root-1',
			qualityProfileId: 'profile-1'
		})
		.run();
	setTracks(TITLES);
	testDb.db
		.insert(schema.downloadClients)
		.values({
			id: 'client-1',
			name: 'Client',
			implementation: 'qbittorrent',
			host: 'localhost',
			port: 8080
		})
		.run();
});

afterEach(() => rm(base, { recursive: true, force: true }));
afterAll(() => destroyTestDb(testDb));

function setTracks(titles: string[]) {
	testDb.db.delete(schema.tracks).run();
	if (titles.length === 0) return;
	testDb.db
		.insert(schema.tracks)
		.values(
			titles.map((title, index) => ({
				id: `track-${index + 1}`,
				albumId: 'album-1',
				title,
				discNumber: 1,
				trackNumber: index + 1,
				position: index + 1
			}))
		)
		.run();
}

const setArtist = (values: Partial<typeof schema.artists.$inferInsert>) =>
	testDb.db.update(schema.artists).set(values).where(eq(schema.artists.id, 'artist-1')).run();

function switchTo(value: string) {
	testDb.db.insert(schema.settings).values({ key: SETTING, value }).run();
}

interface Download {
	/** The tags of one file beyond its number and title. */
	tags?: Tags | ((index: number) => Tags);
	/** A null leaves the title tag out. */
	titles?: Array<string | null>;
	fileNames?: string[];
}

const tagged = (artist: string): Tags => ({ ARTIST: artist });

async function writeDownload({ tags = tagged(OTHER_ACT), titles, fileNames }: Download = {}) {
	await mkdir(download, { recursive: true });
	for (const [index, title] of (titles ?? OTHER_TITLES).entries()) {
		await writeFile(
			join(download, fileNames?.[index] ?? `0${index + 1}.flac`),
			flac({
				TRACKNUMBER: String(index + 1),
				...(title === null ? {} : { TITLE: title }),
				...(typeof tags === 'function' ? tags(index) : tags)
			})
		);
	}
}

function queue(values: Partial<typeof schema.downloadQueue.$inferInsert> = {}) {
	testDb.db
		.insert(schema.downloadQueue)
		.values({
			id: 'queue-1',
			downloadClientId: 'client-1',
			downloadId: 'hash-1',
			infoHash: 'hash-1',
			title: 'Greatest Hits 2020 FLAC',
			protocol: 'torrent',
			status: 'completed',
			mediaItemId: 'item-1',
			outputPath: download,
			addedAt: new Date().toISOString(),
			...values
		})
		.run();
}

const readRow = () => testDb.db.select().from(schema.downloadQueue).get()!;
const blocked = () => testDb.db.select().from(schema.blocklist).all();
const libraryFiles = () =>
	readdir(albumFolder).then(
		(names) => names.sort(),
		() => []
	);

async function expectImported(count = 3) {
	await expect(musicImportService.importFromQueue('queue-1')).resolves.toMatchObject({
		status: 'imported',
		filesImported: count
	});
	expect(blocked()).toEqual([]);
}

async function expectRefused() {
	const sources = await readdir(download);
	await expect(musicImportService.importFromQueue('queue-1')).rejects.toThrow(
		'tagged as another artist'
	);
	expect(await libraryFiles()).toEqual([]);
	expect(await readdir(download)).toEqual(sources);
}

describe('with the setting off', () => {
	it.each([
		['was never set', null],
		['says false', 'false'],
		['holds another word', 'yes'],
		['holds a number', '1'],
		['says TRUE', 'TRUE'],
		['says True', 'True'],
		['holds broken JSON', '{']
	])('imports another artist file for file when the setting %s', async (_case, value) => {
		if (value !== null) switchTo(value);
		await writeDownload();
		queue();

		const result = await musicImportService.importFromQueue('queue-1');

		expect(result).toMatchObject({ status: 'imported', filesImported: 3, tracksMatched: 3 });
		const names = await libraryFiles();
		expect(names).toHaveLength(3);
		for (const [index, name] of names.entries()) {
			const source = await readFile(join(download, `0${index + 1}.flac`));
			expect((await readFile(join(albumFolder, name))).equals(source)).toBe(true);
		}
		expect(testDb.db.select().from(schema.trackFiles).all()).toHaveLength(3);
		expect(readRow()).toMatchObject({ status: 'imported', errorMessage: null });
		expect(blocked()).toEqual([]);
	});
});

describe('with the setting on', () => {
	beforeEach(() => switchTo('true'));

	it('refuses a download tagged as another artist with other songs', async () => {
		await writeDownload();
		queue();

		await expectRefused();

		const message =
			'The files are tagged as another artist: "The Quorls", expected "Paper Lanterns". ' +
			'If this is wrong, set refuseOtherArtistImports to false (PATCH /api/music/settings) and retry the import.';
		// What makes a retry import the files again instead of downloading them
		expect(matchesImportError(message.toLowerCase())).toBe(true);
		expect(readRow()).toMatchObject({ status: 'failed', errorMessage: message });
		expect(blocked()).toMatchObject([
			{ albumId: 'album-1', title: 'Greatest Hits 2020 FLAC', reason: 'import_failed', message }
		]);
		expect(testDb.db.select().from(schema.trackFiles).all()).toEqual([]);
		expect(testDb.db.select().from(schema.albums).get()?.hasFile).toBeFalsy();
	});

	it('leaves the files of the album alone when the download is an upgrade', async () => {
		await mkdir(albumFolder, { recursive: true });
		await writeFile(join(albumFolder, 'old.mp3'), 'old');
		testDb.db.update(schema.albums).set({ path: albumFolder, hasFile: true }).run();
		testDb.db
			.insert(schema.trackFiles)
			.values({
				albumId: 'album-1',
				trackId: 'track-1',
				relativePath: 'old.mp3',
				sizeBytes: 3,
				format: 'MPEG',
				bitrateKbps: 128
			})
			.run();
		await writeDownload();
		queue({ isUpgrade: true });

		await expect(musicImportService.importFromQueue('queue-1')).rejects.toThrow(
			'tagged as another artist'
		);
		expect(await libraryFiles()).toEqual(['old.mp3']);
		expect(testDb.db.select().from(schema.trackFiles).all()).toHaveLength(1);
	});

	it.each<[string, Tags | ((index: number) => Tags)]>([
		[
			'the album artist, whatever the track artists say',
			(i) => ({ ALBUMARTIST: OTHER_ACT, ARTIST: ['Ada Example', 'Vellum Otters', 'Ada'][i] })
		],
		['the track artist where the album artist is blank', { ALBUMARTIST: '  ', ARTIST: OTHER_ACT }],
		[
			'the same name written in other ways',
			(i) => tagged(['The Quorls', 'THE QUORLS!', 'the quorls'][i])
		],
		['a name that shares only "the"', tagged('The Vellum Otters')]
	])('refuses %s', async (_case, tags) => {
		setArtist({ name: 'The Paper Lanterns' });
		await writeDownload({ tags });
		queue();

		await expectRefused();
	});

	it('refuses another act written in the script of the library artist', async () => {
		setArtist({ name: 'Бумажные Фонари' });
		setTracks(CYRILLIC_TITLES);
		await writeDownload({
			tags: tagged('Северные Ветры'),
			titles: ['Железный сад', 'Бархатная миля', 'Ночной паром']
		});
		queue();

		await expectRefused();
	});

	it('imports the same download once the setting is switched off again', async () => {
		await writeDownload();
		queue();
		await expectRefused();

		testDb.db.delete(schema.settings).run();

		await expect(musicImportService.importFromQueue('queue-1')).resolves.toMatchObject({
			status: 'imported',
			filesImported: 3
		});
	});

	it('imports the same files on a retry from the activity page once switched off', async () => {
		await writeDownload();
		queue({ progress: '1' });
		await expectRefused();
		const retry = () =>
			callHandler(retryRoute.POST, 'POST', undefined, { auth: 'admin', params: { id: 'queue-1' } });

		expect((await retry()).status).toBe(400);
		expect(await libraryFiles()).toEqual([]);

		testDb.db.delete(schema.settings).run();

		expect((await retry()).data).toMatchObject({ retryMode: 'import', importStatus: 'imported' });
		expect(await libraryFiles()).toHaveLength(3);
	});

	it('cuts long names in the message', async () => {
		setArtist({ name: 'Lantern '.repeat(30).trim() });
		await writeDownload({ tags: tagged('Quorl '.repeat(30).trim()) });
		queue();

		await expectRefused();

		const cut = (word: string) => `"${word.repeat(30).slice(0, 80)}..."`;
		expect(readRow().errorMessage).toContain(`${cut('Quorl ')}, expected ${cut('Lantern ')}.`);
	});

	it('refuses through the album page import, a dry run included', async () => {
		await writeDownload();
		queue();
		const post = (body: object) =>
			callHandler<{ details: string }>(albumImport.POST, 'POST', body, {
				auth: 'admin',
				params: { id: 'album-1' }
			});

		const dry = await post({ dryRun: true });

		expect(dry.data.details).toContain('tagged as another artist');
		expect(readRow().status).toBe('completed');
		expect(blocked()).toEqual([]);

		await post({});

		expect(readRow().status).toBe('failed');
		expect(blocked()).toHaveLength(1);
		expect(await libraryFiles()).toEqual([]);
	});

	it('imports a folder a person names, whatever its tags', async () => {
		await writeDownload();

		await expect(musicImportService.importFolder('album-1', download)).resolves.toMatchObject({
			filesImported: 3
		});
	});

	// Controls for the titles: the tags name somebody else, the songs are the album's.
	it.each([
		["a band member's own name", 'Ada Example', TITLES],
		['a project name', 'Harbour Project', TITLES],
		['an orchestra of an album with no classical genre', 'Example Chamber Orchestra', TITLES],
		['an uploader', 'DJ Quorl', TITLES],
		[
			'another act, and one file of four names a track',
			OTHER_ACT,
			['Glass Harbour', 'Iron Orchard', 'Velvet Mile', 'Night Ferry']
		],
		[
			'another act, titles with an edition',
			OTHER_ACT,
			['Glass Harbour (Remastered 2011)', 'Iron Orchard', 'Night Ferry']
		],
		[
			'another act, titles with the artist in front',
			OTHER_ACT,
			['Paper Lanterns - Glass Harbour', 'Iron Orchard', 'Night Ferry']
		]
	])('imports the songs of the album tagged as %s', async (_case, artist, titles) => {
		await writeDownload({ tags: tagged(artist), titles });
		queue();

		await expectImported(titles.length);
	});

	it('imports the songs of the album named by the files only', async () => {
		await writeDownload({
			titles: [null, null, null],
			fileNames: ['01 - Glass Harbour.flac', '02 - Slow Tide.flac', '03 - Copper Finch.flac']
		});
		queue();

		await expectImported();
	});

	it('imports a song of the album named by its file, whatever the title tags say', async () => {
		await writeDownload({ fileNames: ['01.flac', '02 - Slow Tide.flac', '03.flac'] });
		queue();

		await expectImported();
	});

	// The plain case with one thing changed; each leaves too little to tell.
	it.each<[string, Array<string | null>]>([
		['there are only two files', ['Iron Orchard', 'Velvet Mile']],
		['there is one file', ['Iron Orchard']],
		['only two files have a title tag', ['Iron Orchard', 'Velvet Mile', null]],
		['the titles differ in their numbers only', ['Quorl 1', 'Quorl 2', 'Quorl 3']],
		['every title is the same', ['Quorl Presents', 'Quorl Presents', 'Quorl presents!']],
		['the titles are numbers', ['1', '02', '2011']],
		['the titles are numbered places', ['Track 01', 'Track02', 'CD1 A1']]
	])('imports when %s', async (_case, titles) => {
		await writeDownload({ titles });
		queue();

		await expectImported(titles.length);
	});

	it('imports when only the file names say which songs they are', async () => {
		await writeDownload({
			titles: [null, null, null],
			fileNames: ['01 - Iron Orchard.flac', '02 - Velvet Mile.flac', '03 - Night Ferry.flac']
		});
		queue();

		await expectImported();
	});

	// Two titles that name a song and a third that does not
	it.each([
		...[
			'audio cd disc disk faixa movement nr no number part piste pista side spur titel title',
			'traccia track unbekannt unknown untitled'
		]
			.join(' ')
			.split(' '),
		'www.quorl',
		'A1',
		'Track07',
		'quorl://vault',
		...['com', 'net', 'org', 'ru', 'info', 'biz', 'cc'].map((end) => `quorlvault.${end}`)
	])('does not count "%s" as the title of a song', async (word) => {
		await writeDownload({ titles: ['Iron Orchard', 'Velvet Mile', word] });
		queue();

		await expectImported();
	});

	it.each(['дорожка', 'трек'])('does not count "%s" as the title of a song', async (word) => {
		setArtist({ name: 'Бумажные Фонари' });
		setTracks(CYRILLIC_TITLES);
		await writeDownload({
			tags: tagged('Северные Ветры'),
			titles: ['Железный сад', 'Бархатная миля', `${word} 3`]
		});
		queue();

		await expectImported();
	});

	// The third title is one of the album's in another way of writing it.
	it.each([
		['Glass Harbour', 'Glass Harbour (Live at Quorl Hall)'],
		['Glass Harbour (Live)', 'Glass Harbour (Night Mix)'],
		['Glass Harbour [Demo]', 'Glass Harbour [Edit]'],
		['Glass Harbour feat. Ada', 'Glass Harbour feat. Bo'],
		['Glass Harbour ft. Ada', 'Glass Harbour ft. Bo'],
		['Glass Harbour featuring Ada', 'Glass Harbour featuring Bo'],
		["Don't Look", 'Quorl - Dont Look'],
		['Harbour Study No. 4 in D-flat', 'Harbour Study in D flat, Op. 71 No. 4'],
		['Red Paper Sail', 'Sail, Paper, Red'],
		['(One Way)', '(One Way)'],
		['Tide Pt. 1', 'Tide Part 1'],
		['Salt & Iron', 'Salt and Iron'],
		["Don't Look", 'Dont Look'],
		['Mädchen', 'Maedchen'],
		['Straße', 'Strasse'],
		['Søvn', 'Sovn'],
		['Moonlight', 'Moon Light'],
		['Ash', 'ASH!'],
		['Home', 'Coming Home'],
		['Quorl Sinfonietta: I. Vivace leggero', 'Vivace leggero'],
		['Allegro', 'Quorl Suite: I. Allegro']
	])('imports when the library says "%s" and a file "%s"', async (listed, found) => {
		setTracks([listed, 'Copper Finch', 'Paper Moon']);
		await writeDownload({ titles: ['Iron Orchard', 'Velvet Mile', found] });
		queue();

		await expectImported();
	});

	it.each([
		['a short title is only part of a longer one', 'Ash', 'Ash Cloud'],
		['a title is only part of a word', 'Port', 'Portal'],
		['both titles are marks only', '???', '!!!'],
		['two words are the same in another order', 'Paper Sail', 'Sail Paper'],
		['one word of three is missing', 'Red Paper Sail', 'Sail Paper Blue']
	])('refuses when %s', async (_case, listed, found) => {
		setTracks([listed, 'Copper Finch', 'Paper Moon', 'Glass Harbour']);
		await writeDownload({ titles: [...OTHER_TITLES, found] });
		queue();

		await expectRefused();
	});

	it.each([
		['lists two tracks', ['Glass Harbour', 'Slow Tide']],
		['lists tracks without real titles', ['Untitled 1', 'Untitled 2', 'Untitled 3']],
		['lists no tracks', []]
	])('imports when the library %s', async (_case, listed) => {
		setTracks(listed);
		await writeDownload();
		queue();

		await expectImported();
	});

	it('imports when library, tags and titles are all in Chinese characters', async () => {
		setArtist({ name: '纸灯笼乐团队' });
		setTracks(['玻璃港湾', '缓慢潮汐', '铜色雀鸟']);
		await writeDownload({
			tags: tagged('北风乐团队'),
			titles: ['铁果园', '天鹅绒英里', '夜间渡轮']
		});
		queue();

		await expectImported();
	});

	it('imports when a file name is in another script', async () => {
		await writeDownload({ fileNames: ['01 - Железный сад.flac', '02.flac', '03.flac'] });
		queue();

		await expectImported();
	});

	// Right downloads that only the artist tags can tell: no title says anything.
	it.each<[string, Tags | ((index: number) => Tags)]>([
		['Various Artists', tagged('Various Artists')],
		['VA', tagged('VA')],
		['V.A.', tagged('V.A.')],
		['Various_Artists', tagged('Various_Artists')],
		['Soundtrack', tagged('Soundtrack')],
		['Diverse', tagged('Diverse')],
		['Verschiedene Interpreten', tagged('Verschiedene Interpreten')],
		['Unknown Performer', tagged('Unknown Performer')],
		['a name with a control character', tagged('The Quorls\u0007')],
		['a name with a lost character', tagged('The Qu\uFFFDrls')],
		['an address with no ending', tagged('quorl://vault')],
		['a placeholder', tagged('<unknown>')],
		['the word for the field', tagged('Artist')],
		['a web address', tagged('www.example-site.org')],
		['a site name', tagged('MusicSiteRip.com')],
		['a site written with spaces', tagged('example site com')],
		['a domain', tagged('quorlmusic.example')],
		['a label', tagged('Example Records')],
		['a genre', tagged('Electronica')],
		['two genre words', tagged('Alternative Rock')],
		['one short word', tagged('Xylo')],
		['numbers only', tagged('20201 20212')],
		['a genre and a number', tagged('Rock 20201')],
		['a user name', tagged('quorl1987')],
		['an abbreviation with dots', tagged('E.E.O.X.Q.')],
		['single letters', tagged('Q Z X V K')],
		['mojibake of a Cyrillic name', tagged('Êèíîøêà Ôîíàðè')],
		['mojibake with symbols', tagged('Ð¤Ð¾Ð½Ð°Ñ€Ð¸ ÐºÐ¸Ð½Ð¾')],
		['question marks', tagged('Lanter?? Orchar?')],
		['another script', tagged('Бумажные Фонари')],
		['two scripts in one name', tagged('Фонари Harbour Band')],
		['Chinese characters', tagged('北风乐团队')],
		['the name in one word', tagged('PaperLanterns')],
		['the name in one word with more', tagged('PaperLanternsOfficial')],
		['the name turned around', tagged('Lanterns, Paper')],
		['the name with accents', tagged('Päper Lánterns')],
		['the name with a guest', tagged('Paper Lanterns feat. Ada Example')],
		['no artist at all', {}],
		['an artist on only the first file', (i) => (i === 0 ? tagged(OTHER_ACT) : {})],
		['an artist on only the last file', (i) => (i === 2 ? tagged(OTHER_ACT) : {})],
		['artists that differ', (i) => tagged(['The Quorls', 'Vellum Otters', 'The Quorls'][i])],
		[
			'a label as album artist and the artist on the tracks',
			{ ALBUMARTIST: 'Harbour House', ARTIST: ARTIST }
		],
		[
			'the artist only in the album artist sort name',
			{ ALBUMARTIST: OTHER_ACT, ALBUMARTISTSORT: ARTIST }
		],
		['the artist only in the artist sort name', { ARTIST: OTHER_ACT, ARTISTSORT: ARTIST }],
		['the artist among several', { ARTIST: [OTHER_ACT, ARTIST] }]
	])('imports other titles tagged with %s', async (_case, tags) => {
		await writeDownload({ tags });
		queue();

		await expectImported();
	});

	it.each([
		['with a letter written plain', 'Brøndqvist', 'Brondqvist'],
		['with a ligature written plain', 'Kræm', 'Kram'],
		['with a sharp s written plain', 'Muß', 'Muss'],
		['with a barred l written plain', 'Łąka', 'Laka'],
		['with an umlaut written as two letters', 'Lär', 'Laer'],
		['with apostrophes left out', "Qu'o'r", 'Quor'],
		['with & written as and', 'Q&Z', 'Q and Z'],
		['made of words that are otherwise ignored', 'The And The', 'Vellum Otters'],
		['written with a sign for a letter', 'Qu$rlex', 'Quorlex'],
		['written as one word or two', 'QuXo', 'Qu Xo'],
		['two letters away', 'Vexalon', 'Vexaryn'],
		['two letters away at five letters', 'Vexal', 'Vexon'],
		['of five letters inside a longer one', 'Vexal', 'Vexalorium'],
		['that is in Chinese characters', '纸灯笼乐团队', 'Vellum Otters']
	])('imports a download of an artist %s', async (_case, artist, tag) => {
		setArtist({ name: artist });
		await writeDownload({ tags: tagged(tag) });
		queue();

		await expectImported();
	});

	it.each([
		['three letters away', 'Vexalon', 'Vexiryn'],
		['one letter away at four letters', 'Kyxo', 'Ky Xa'],
		['of four letters inside a longer one', 'Vexa', 'Vexalorium']
	])('refuses a download of an artist %s', async (_case, artist, tag) => {
		setArtist({ name: artist });
		await writeDownload({ tags: tagged(tag) });
		queue();

		await expectRefused();
	});

	// The library says in its own words that there is no one artist.
	it.each(
		[
			'va|v a|aa vv|vv aa|ost|diverse|divers|diversi|diversos|varios|varias|varies|variados',
			'verschiedene|verschillende|vari|multi|Artistes Variés|Vários Artistas|Artisti Vari',
			'Verschiedene Künstler|Verschiedene Interpreten|Diverse Artiesten|Verschillende Artiesten',
			'Artistes Divers|Interprètes Divers|Varios Intérpretes|Diversos Autores|Artisti Diversi',
			'Multi Interpretes|Diverse Interpreti|Varios Artists|Varios Artist|Various Artists',
			'Sampler|Compilations|Blandade Artister|Różni Wykonawcy|Különböző Előadók'
		]
			.join('|')
			.split('|')
	)('imports whatever the tags say when the library artist is "%s"', async (name) => {
		setArtist({ name });
		await writeDownload({ tags: tagged('Harbour Selector') });
		queue();

		await expectImported();
	});

	it('imports a download tagged with the initials, "the" counted', async () => {
		setArtist({ name: 'The Amber Coast Night Signal' });
		await writeDownload({ tags: tagged('TACNS') });
		queue();

		await expectImported();
	});

	it.each(['albumartists', 'MUSICBRAINZ_ALBUMARTISTID'])(
		'imports a download that names the artist in %s only',
		async (field) => {
			const mbid = '11111111-2222-3333-4444-555555555555';
			setArtist({ mbid });
			const value = field === 'albumartists' ? ARTIST : mbid;
			await writeDownload({ tags: { ALBUMARTIST: OTHER_ACT, [field]: value } });
			queue();

			await expectImported();
		}
	);

	it('imports when an album artist of one file is the library artist', async () => {
		await writeDownload({
			tags: (i) => ({ ALBUMARTIST: OTHER_ACT, ARTIST: i === 2 ? ARTIST : 'Ada Example' })
		});
		queue();

		await expectImported();
	});

	it('imports a download tagged with the initials of the artist', async () => {
		setArtist({ name: 'The Amber Coast Night Signal Choir' });
		await writeDownload({ tags: tagged('ACNSC') });
		queue();

		await expectImported();
	});

	it.each([
		{ written: 'in lower case', tag: (mbid: string) => mbid },
		{ written: 'in upper case', tag: (mbid: string) => mbid.toUpperCase() }
	])("imports a download that carries the artist's MusicBrainz id $written", async ({ tag }) => {
		const mbid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
		setArtist({ mbid });
		await writeDownload({ tags: { ARTIST: OTHER_ACT, MUSICBRAINZ_ARTISTID: tag(mbid) } });
		queue();

		await expectImported();
	});

	it('imports a download tagged with the sort name of the artist', async () => {
		setArtist({ sortName: 'Lamplighters, Ada' });
		await writeDownload({ tags: tagged('Ada Lamplighters') });
		queue();

		await expectImported();
	});

	it('imports a download tagged with a name a track credits', async () => {
		testDb.db
			.update(schema.tracks)
			.set({ artistCredit: 'Paper Lanterns & Vellum Otters' })
			.where(eq(schema.tracks.id, 'track-2'))
			.run();
		await writeDownload({ tags: tagged('Vellum Otters') });
		queue();

		await expectImported();
	});

	it.each<[string, () => unknown]>([
		[
			'a soundtrack',
			() =>
				testDb.db
					.update(schema.albums)
					.set({ secondaryTypes: ['Soundtrack'] })
					.run()
		],
		['classical music', () => setArtist({ genres: ['Classical'] })],
		['by various artists', () => setArtist({ name: 'Various Artists' })]
	])('imports whatever the tags say when the album is %s', async (_case, change) => {
		change();
		await writeDownload();
		queue();

		await expectImported();
	});

	it('imports when the tags cannot be read again', async () => {
		secondRead.fails = true;
		await writeDownload();
		queue();

		await expectImported();
	});

	it.each([
		['the library', CYRILLIC_TITLES, OTHER_TITLES],
		['the files', TITLES, CYRILLIC_TITLES]
	])('imports when the titles of %s are in another script', async (_case, known, titles) => {
		setTracks(known);
		await writeDownload({ titles });
		queue();

		await expectImported();
	});
});

describe('the setting in the music settings', () => {
	const patch = (body: unknown) =>
		callHandler(settingsRoute.PATCH, 'PATCH', body, { auth: 'admin' });
	const get = () =>
		callHandler<Record<string, unknown>>(settingsRoute.GET, 'GET', undefined, { auth: 'user' });
	const stored = () =>
		testDb.db.select().from(schema.settings).where(eq(schema.settings.key, SETTING)).get()?.value;

	it('is off until a request switches it on, and can be switched off again', async () => {
		expect((await get()).data.refuseOtherArtistImports).toBe(false);

		const on = await patch({ refuseOtherArtistImports: true });

		expect(on).toEqual({ status: 200, data: { success: true, refuseOtherArtistImports: true } });
		expect((await get()).data.refuseOtherArtistImports).toBe(true);

		await patch({ refuseOtherArtistImports: false });

		expect((await get()).data.refuseOtherArtistImports).toBe(false);
	});

	it('stays as it is when the default profile is saved', async () => {
		switchTo('true');

		const saved = await patch({ defaultProfileId: 'profile-1' });

		expect(saved).toEqual({
			status: 200,
			data: { success: true, defaultProfileId: 'profile-1' }
		});
		expect(stored()).toBe('true');
	});

	it.each([
		['nothing', {}, 400],
		['a word instead of true or false', { refuseOtherArtistImports: 'yes' }, 400],
		['a profile that is not there', { defaultProfileId: 'x', refuseOtherArtistImports: true }, 404]
	])('changes nothing for a request with %s', async (_case, body, status) => {
		expect((await patch(body)).status).toBe(status);
		expect(stored()).toBeUndefined();
	});
});
