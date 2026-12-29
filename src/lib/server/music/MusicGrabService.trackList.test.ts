/**
 * The search for one track lists releases that the search for its album does not
 * return: a single that names only the song, and one file of a Soulseek peer. A
 * grab of such a row has to find it in the list the person picked it from.
 *
 * The routes, the search with its cache, the grab, the slskd client, the importer
 * and the files are real, on a test database and temporary folders. The indexer,
 * the usenet and torrent clients and slskd's HTTP answers are stand-ins.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '#lib/server/db/schema.js';
import type { SearchCriteria } from '#lib/server/indexers/types/index.js';
import type { SearchOrchestratorOptions } from '#lib/server/indexers/search/SearchOrchestrator.js';
import type { MusicReleaseCandidate } from './MusicSearchService.js';
import { api } from '../../../test/api-helper.js';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper.js';
import { createMockIndexer } from '../../../test/fixtures/indexers.js';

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

// The guard caches the root folders, and every test here has new ones.
vi.mock('#lib/server/filesystem/path-guard.js', async (importOriginal) => ({
	...(await importOriginal<object>()),
	isPathInsideManagedRoot: async () => true
}));

interface Release {
	title: string;
	guid: string;
	protocol: string;
	/** The songs its description names; an indexer can search that too. */
	songs?: string;
	[field: string]: unknown;
}

/** What the indexer holds, and every query it was sent. */
let releases: Release[];
let asked: string[];

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const indexer = createMockIndexer({
	id: 'indexer-1',
	name: 'Example Indexer',
	protocol: 'usenet',
	capabilities: {
		search: { available: true, supportedParams: ['q'] },
		musicSearch: { available: true, supportedParams: ['q'] },
		categories: new Map([[3040, 'Audio/Lossless']]),
		supportsPagination: false,
		supportsInfoHash: false,
		limitMax: 100,
		limitDefault: 100,
		searchFormats: {}
	},
	// As an indexer does: only entries with every word of the query.
	search: async (criteria) => {
		const { query } = criteria as { query: string };
		asked.push(query);
		return releases
			.filter(({ title, songs = '' }) => {
				const entry = words(`${title} ${songs}`);
				return words(query).every((word) => entry.includes(word));
			})
			.map((release) => ({ ...release }));
	}
});
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		getIndexer: async () => undefined,
		search: (criteria: SearchCriteria, options: SearchOrchestratorOptions) =>
			getSearchOrchestrator().search([indexer as never], criteria, options)
	})
}));

const addDownload = vi.hoisted(() => vi.fn());
const clients = vi.hoisted(() => new Map<string, { client: object; instance: object }>());
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientForProtocol: async (protocol: string) => clients.get(protocol),
		getClientInstance: async () => clients.get('usenet')?.instance,
		getClient: async () => clients.get('usenet')?.client
	})
}));

const { getSearchOrchestrator, clearSearchCache } =
	await import('#lib/server/indexers/search/SearchOrchestrator.js');
const { SlskdClient } = await import('#lib/server/downloadClients/slskd/SlskdClient.js');
const { blocklistService } = await import('#lib/server/blocklist/BlocklistService.js');
const { soulseekSearchService } = await import('./soulseek/SoulseekSearch.js');
const { musicImportService } = await import('./MusicImportService.js');
const { autoSearchAlbum } = await import('./MusicAutoSearch.js');
const { searchMissingMusic } = await import('./MusicMonitoringSearch.js');
const { searchMusicUpgrades } = await import('./MusicUpgradeSearch.js');
const albumSearch = await import('../../../routes/api/music/albums/[id]/search/+server.js');
const artistSearch = await import('../../../routes/api/music/artists/[id]/releases/+server.js');
const trackSearch = await import('../../../routes/api/music/tracks/[id]/search/+server.js');
const grabRoute = await import('../../../routes/api/music/albums/[id]/grab/+server.js');
const retryRoute = await import('../../../routes/api/queue/[id]/retry/+server.js');

const NOTHING = 'No release passed the quality profile for this album';
const GONE = 'That Soulseek result is no longer available; search the album again';
const SINGLE = 'The Paper Lanterns - Paper Boats 24BIT FLAC';
const ALBUM_RIP = 'The Paper Lanterns - Glass Harbour FLAC';
const TRACKS = ['Opening Bell', 'Paper Boats', 'Glass Harbour'];

function release(title: string, more: Partial<Release> = {}): Release {
	return {
		title,
		guid: `guid of ${title}`,
		protocol: 'usenet',
		categories: [3040],
		downloadUrl: `http://indexer.test/${encodeURIComponent(title)}`,
		size: 40_000_000,
		publishDate: new Date('2026-01-01'),
		indexerId: 'indexer-1',
		indexerName: 'Example Indexer',
		...more
	};
}

/** What the peers share, every text the network was searched for, every batch asked for. */
let shared: Array<{ username: string; filename: string; length: number; size?: number }>;
let networkSearches: string[];
let batches: Array<{
	username: string;
	files: Array<{ filename: string }>;
	options: { destination: string };
}>;

async function slskd(url: string, init: RequestInit = {}): Promise<Response> {
	const path = new URL(url).pathname.replace('/api/v0', '');
	const json = (value: unknown) => new Response(JSON.stringify(value));
	if (path === '/searches' && init.method === 'POST') {
		networkSearches.push(JSON.parse(String(init.body)).searchText);
		return json({ id: 's1', state: 'InProgress', isComplete: false });
	}
	if (path === '/searches/s1/responses') {
		return json(
			[...new Set(shared.map(({ username }) => username))].map((username) => ({
				username,
				hasFreeUploadSlot: true,
				queueLength: 0,
				uploadSpeed: 1,
				files: shared
					.filter((file) => file.username === username)
					.map(({ filename, length, size = 30_000_000 }) => ({ filename, length, size }))
			}))
		);
	}
	if (path === '/searches/s1') return json({ id: 's1', state: 'Completed', isComplete: true });
	if (path === '/transfers/downloads/batches') {
		const batch = JSON.parse(String(init.body));
		batches.push(batch);
		return json({ id: `batch-${batches.length}`, username: batch.username, transfers: [] });
	}
	throw new Error(`unexpected request: ${init.method ?? 'GET'} ${url}`);
}

let base: string;
let albumFolder: string;

const realNow = Date.now;
let ahead = 0;
/** Lets the time of day jump; no timer fires. */
const later = (minutes: number) => (ahead += minutes * 60_000);

beforeEach(async () => {
	// Soulseek's answers are kept for 15 minutes, also from test to test.
	later(60);
	vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
	releases = [release(SINGLE), release(ALBUM_RIP, { songs: TRACKS.join(' ') })];
	shared = [];
	asked = [];
	networkSearches = [];
	batches = [];
	clearSearchCache();
	vi.stubGlobal('fetch', vi.fn(slskd));
	addDownload.mockReset().mockResolvedValue('download-1');
	clients.clear();
	for (const protocol of ['usenet', 'torrent']) {
		clients.set(protocol, {
			client: { id: 'client-1', name: 'Client', categoryMap: { music: 'music' } },
			instance: { addDownload, getDownloads: async () => [] }
		});
	}
	clients.set('soulseek', {
		client: { id: 'client-1', name: 'slskd', downloadPathRemote: '/data' },
		instance: new SlskdClient({ host: 'slskd.test', port: 5030, useSsl: false } as never)
	});

	base = await mkdtemp(join(tmpdir(), 'cinephage-track-list-'));
	albumFolder = join(base, 'library', 'The Paper Lanterns', 'Glass Harbour');
	clearTestDb(testDb);
	const { db } = testDb;
	db.delete(schema.blocklist).run();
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
			port: 8080
		})
		.run();
	db.insert(schema.rootFolders)
		.values({ id: 'root-1', name: 'Music', path: join(base, 'library'), mediaType: 'music' })
		.run();
	db.insert(schema.artists)
		.values({ id: 'artist-1', name: 'The Paper Lanterns', monitored: true })
		.run();
	for (const [n, title, songs] of [
		[1, 'Glass Harbour', TRACKS],
		[2, 'Winter Maps', ['Far Shore']]
	] as const) {
		db.insert(schema.mediaItems)
			.values({ id: `item-${n}`, kind: 'album', title })
			.run();
		db.insert(schema.albums)
			.values({
				id: `album-${n}`,
				mediaItemId: `item-${n}`,
				artistId: 'artist-1',
				title,
				rootFolderId: 'root-1',
				qualityProfileId: 'hires',
				monitored: n === 1
			})
			.run();
		for (const [index, song] of songs.entries()) {
			db.insert(schema.tracks)
				.values({
					id: n === 1 ? `track-${index + 1}` : 'other-track',
					albumId: `album-${n}`,
					title: song,
					duration: LENGTHS[song],
					discNumber: 1,
					trackNumber: index + 1,
					position: index + 1
				})
				.run();
		}
	}
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	await rm(base, { recursive: true, force: true });
});
afterAll(() => destroyTestDb(testDb));

/** The paced searches wait for seconds; run those waits at once. */
async function settle<T>(start: () => Promise<T>): Promise<T> {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		let done = false;
		const promise = start().finally(() => (done = true));
		promise.catch(() => undefined);
		while (!done) await vi.advanceTimersByTimeAsync(1_000);
		return await promise;
	} finally {
		vi.useRealTimers();
	}
}

type List = { candidates: MusicReleaseCandidate[] };
const listOf = async (route: { POST: Parameters<typeof api.post>[0] }, id: string) =>
	(await settle(() => api.post<List>(route.POST, {}, { params: { id } }))).data.candidates;
const trackList = (trackId = 'track-2') => listOf(trackSearch, trackId);

/** The row a person clicks, by its title or by a part of its guid. */
function row(list: MusicReleaseCandidate[], name: string): string {
	const found = list.find(({ title, guid }) => title === name || guid?.startsWith(name));
	if (!found?.guid) throw new Error(`the list has no ${name}`);
	return found.guid;
}

const grab = (body: Record<string, unknown>, albumId = 'album-1') =>
	settle(() =>
		api.post<{ title?: string; error?: string; queueId?: string }>(grabRoute.POST, body, {
			params: { id: albumId }
		})
	);

const queue = () => testDb.db.select().from(schema.downloadQueue).all();
const refused = (error: string) => ({ status: 400, data: { error } });

interface Song {
	song: string;
	track: number;
	bits?: 16 | 24;
}

/** Seconds. */
const LENGTHS: Record<string, number> = {
	'Opening Bell': 40,
	'Paper Boats': 60,
	'Glass Harbour': 80,
	'Far Shore': 100
};

/** WAV audio as long as the song, with its title and a track number. */
function audio({ song, track, bits = 16 }: Song): Buffer {
	const chunk = (id: string, data: Buffer) => {
		const header = Buffer.alloc(8);
		header.write(id);
		header.writeUInt32LE(data.length, 4);
		return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
	};
	const text = (id: string, value: string) => chunk(id, Buffer.from(`${value}\0`, 'latin1'));
	const bytesPerSecond = (1_000 * bits) / 8;
	const format = Buffer.alloc(16);
	format.writeUInt16LE(1, 0);
	format.writeUInt16LE(1, 2);
	format.writeUInt32LE(1_000, 4);
	format.writeUInt32LE(bytesPerSecond, 8);
	format.writeUInt16LE(bits / 8, 12);
	format.writeUInt16LE(bits, 14);
	const info = [Buffer.from('INFO'), text('INAM', song), text('ITRK', String(track))];
	return chunk(
		'RIFF',
		Buffer.concat([
			Buffer.from('WAVE'),
			chunk('fmt ', format),
			chunk('data', Buffer.alloc(LENGTHS[song] * bytesPerSecond, song)),
			chunk('LIST', Buffer.concat(info))
		])
	);
}

async function write(folder: string, songs: Song[]) {
	await mkdir(folder, { recursive: true });
	for (const song of songs) {
		await writeFile(join(folder, `0${song.track} - ${song.song}.wav`), audio(song));
	}
}

/** The client has finished `queueId` in `folder`. */
async function importDownload(queueId: string | undefined, folder: string) {
	testDb.db
		.update(schema.downloadQueue)
		.set({ status: 'completed', outputPath: folder })
		.where(eq(schema.downloadQueue.id, queueId!))
		.run();
	return musicImportService.importFromQueue(queueId!);
}

/** Each library file with its track, the song that is heard and its bit depth. */
async function library() {
	const files = testDb.db.select().from(schema.trackFiles).all();
	const lines = await Promise.all(
		files.map(async ({ trackId, relativePath }) => {
			const bytes = await readFile(join(albumFolder, relativePath));
			const song = Object.keys(LENGTHS).find((name) => bytes.includes(name + name));
			return `${trackId}: ${song}, ${bytes.readUInt16LE(34)} bit`;
		})
	);
	expect(await readdir(albumFolder).catch(() => [])).toHaveLength(files.length);
	return lines.sort();
}

describe('a release from the list of a track', () => {
	it('is grabbed when it is a single that names only the song', async () => {
		const releaseGuid = row(await trackList(), SINGLE);

		const answer = await grab({ releaseGuid, trackId: 'track-2' });

		expect(answer).toMatchObject({ status: 201, data: { title: SINGLE } });
		expect(addDownload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: SINGLE }));
		expect(queue()).toMatchObject([{ title: SINGLE, mediaItemId: 'item-1', isUpgrade: false }]);
	});

	it('is grabbed as a torrent too', async () => {
		const infoHash = 'a'.repeat(40);
		releases = [
			release(SINGLE, {
				protocol: 'torrent',
				downloadUrl: undefined,
				magnetUrl: `magnet:?xt=urn:btih:${infoHash}`,
				infoHash
			})
		];
		const releaseGuid = row(await trackList(), SINGLE);

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });

		expect(queue()).toMatchObject([{ title: SINGLE, protocol: 'torrent', infoHash }]);
	});

	it('is found below the rows the list shows', async () => {
		releases = [
			...Array.from({ length: 40 }, (_, n) => release(`${SINGLE} ${n + 10}`)),
			release('The Paper Lanterns - Paper Boats MP3 128')
		];
		const list = await trackList();
		expect(list).toHaveLength(30);

		const last = releases.at(-1)!;
		expect(list.map(({ guid }) => guid)).not.toContain(last.guid);

		expect(await grab({ releaseGuid: last.guid, trackId: 'track-2' })).toMatchObject({
			status: 201,
			data: { title: last.title }
		});
	});

	it('is grabbed when it is an album rip, as without the track (control)', async () => {
		const releaseGuid = row(await trackList(), ALBUM_RIP);

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });
		testDb.db.delete(schema.downloadQueue).run();
		expect(await grab({ releaseGuid })).toMatchObject({ status: 201 });
	});

	it('is taken although the list marks it as rejected, as one of the album list is', async () => {
		const [name, albumName] = ['Paper Boats', 'Glass Harbour'].map(
			(title) => `The Paper Lanterns - ${title} MP3 128`
		);
		releases = [release(name), release(albumName)];
		const [single] = await trackList();
		const [rip] = await listOf(albumSearch, 'album-1');
		expect([single, rip]).toMatchObject([
			{ title: name, accepted: false },
			{ title: albumName, accepted: false }
		]);

		expect(await grab({ releaseGuid: rip.guid })).toMatchObject({ status: 201 });
		testDb.db.delete(schema.downloadQueue).run();
		expect(await grab({ releaseGuid: single.guid, trackId: 'track-2' })).toMatchObject({
			status: 201
		});
	});

	it('is refused when it is on the blocklist by then', async () => {
		const releaseGuid = row(await trackList(), SINGLE);
		vi.spyOn(blocklistService, 'isBlocklisted').mockResolvedValue({
			blocked: true,
			reason: 'Blocked by hand'
		} as never);

		const answer = await grab({ releaseGuid, trackId: 'track-2' });

		expect(answer).toMatchObject(refused('Blocked by hand'));
		expect(queue()).toEqual([]);
	});

	/** Listed for the song, then only an indexer's answer for the album has it. */
	async function goneFromTheSongSearch(protocol: string) {
		const infoHash = 'b'.repeat(40);
		const rip =
			protocol === 'torrent'
				? {
						protocol,
						downloadUrl: undefined,
						magnetUrl: `magnet:?xt=urn:btih:${infoHash}`,
						infoHash
					}
				: {};
		releases = [release(ALBUM_RIP, { ...rip, songs: TRACKS.join(' ') })];
		const releaseGuid = row(await trackList(), ALBUM_RIP);
		releases = [release(ALBUM_RIP, rip)];
		later(6);
		asked = [];
		return releaseGuid;
	}

	const queued = () =>
		queue().map(({ id: _, addedAt: _added, ...rest }) => ({ ...rest, startedAt: undefined }));

	it.each(['usenet', 'torrent'])(
		'is taken from the search for the album when that for the song has lost it (%s)',
		async (protocol) => {
			const releaseGuid = await goneFromTheSongSearch(protocol);

			expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });

			expect(asked).toEqual(['The Paper Lanterns Paper Boats', 'The Paper Lanterns Glass Harbour']);
			const withTrack = queued();
			testDb.db.delete(schema.downloadQueue).run();
			expect(await grab({ releaseGuid })).toMatchObject({ status: 201 });
			expect(withTrack).toEqual(queued());
		}
	);

	it('is refused when neither search has it', async () => {
		const releaseGuid = await goneFromTheSongSearch('usenet');
		releases = [];

		const answer = await grab({ releaseGuid, trackId: 'track-2' });

		expect(answer).toMatchObject(refused(NOTHING));
		expect(asked).toEqual(['The Paper Lanterns Paper Boats', 'The Paper Lanterns Glass Harbour']);
		expect(queue()).toEqual([]);
	});

	it('is refused as before when the grab does not name the track (control)', async () => {
		const releaseGuid = row(await trackList(), SINGLE);

		expect(await grab({ releaseGuid })).toMatchObject(refused(NOTHING));
		expect(queue()).toEqual([]);
	});

	it('is the best one of the album when the grab names a track only (control)', async () => {
		expect(await grab({ trackId: 'track-2' })).toMatchObject({
			status: 201,
			data: { title: ALBUM_RIP }
		});
		expect(asked).toEqual(['The Paper Lanterns Glass Harbour']);
	});

	it.each([
		['a track of another album', 'other-track'],
		['a track that is gone', 'no-such-track']
	])('is grabbed from the album list when the grab names %s (control)', async (_, trackId) => {
		const releaseGuid = row(await trackList(), ALBUM_RIP);
		asked = [];

		expect(await grab({ releaseGuid, trackId })).toMatchObject({ status: 201 });

		expect(asked).toEqual(['The Paper Lanterns Glass Harbour']);
	});

	it.each(['other-track', 'no-such-track'])(
		'does not look in the list of %s for a single',
		async (trackId) => {
			const releaseGuid = row(await trackList(), SINGLE);
			asked = [];

			const answer = await grab({ releaseGuid, trackId });

			expect(answer).toMatchObject(refused(NOTHING));
			expect(asked).toEqual(['The Paper Lanterns Glass Harbour']);
			expect(queue()).toEqual([]);
		}
	);

	it.each([7, null, ['track-2']])('is refused when the track is %j', async (trackId) => {
		const answer = await grab({ releaseGuid: 'any', trackId });

		expect(answer).toMatchObject(refused('trackId must be a string'));
		expect(asked).toEqual([]);
	});
});

describe('a Soulseek file from the list of a track', () => {
	const FILE = 'Music\\Mixes\\Paper Boats.flac';
	beforeEach(() => {
		shared = [{ username: 'examplepeer', filename: FILE, length: 60 }];
	});

	it('is grabbed alone, and the network is not searched again', async () => {
		const releaseGuid = row(await trackList(), 'slskd-');
		expect(networkSearches).toHaveLength(1);

		const answer = await grab({ releaseGuid, trackId: 'track-2' });

		expect(answer).toMatchObject({ status: 201 });
		expect(networkSearches).toHaveLength(1);
		expect(batches).toMatchObject([
			{ username: 'examplepeer', files: [{ filename: FILE, size: 30_000_000 }] }
		]);
		expect(batches[0].files).toHaveLength(1);
		expect(queue()).toMatchObject([{ protocol: 'soulseek', mediaItemId: 'item-1' }]);
	});

	it.each([
		[
			'Music\\Paper Boats (Instrumentals)\\02 Paper Boats.flac',
			'Paper Boats (Instrumentals)/02 Paper Boats.flac'
		],
		['Music\\Paper Boats.flac', 'Music/Paper Boats.flac'],
		['Paper Boats.flac', 'Paper Boats.flac'],
		['\\Paper Boats.flac', 'Paper Boats.flac']
	])('is listed with its folder and file name: %s', async (filename, peerFile) => {
		shared = [{ username: 'examplepeer', filename, length: 60 }];

		const list = await trackList();

		expect(list.filter(({ protocol }) => protocol === 'soulseek')).toMatchObject([
			{ title: 'The Paper Lanterns - Paper Boats [FLAC]', peerFile }
		]);
		expect(list.filter((candidate) => 'peerFile' in candidate)).toHaveLength(1);
	});

	it('is the only kind of row with a file name: a folder of the album list has none (control)', async () => {
		shared = TRACKS.map((song, index) => ({
			username: 'examplepeer',
			filename: `Glass Harbour\\0${index + 1} ${song}.flac`,
			length: LENGTHS[song]
		}));

		const list = await listOf(albumSearch, 'album-1');

		expect(list.map(({ protocol }) => protocol)).toContain('soulseek');
		expect(list.filter((candidate) => 'peerFile' in candidate)).toEqual([]);
	});

	it('is grabbed although the peer has gone offline in the list of the next search', async () => {
		const releaseGuid = row(await trackList(), 'slskd-');
		shared = [];

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });
	});

	it('is looked for again when the list is older than 15 minutes', async () => {
		const releaseGuid = row(await trackList(), 'slskd-');

		later(16);
		shared = [{ username: 'examplepeer', filename: FILE, length: 60, size: 31_000_000 }];

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });
		expect(networkSearches).toHaveLength(2);
		// The row of the new list is the one that is grabbed.
		expect(queue()).toMatchObject([{ size: 31_000_000 }]);
	});

	it('is refused when that list is older and the peer is gone', async () => {
		const releaseGuid = row(await trackList(), 'slskd-');
		later(16);
		shared = [];

		asked = [];
		networkSearches = [];

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject(refused(GONE));
		expect(batches).toEqual([]);
		// Only the search for the song is repeated: that for the album has no files.
		expect(asked).toEqual(['The Paper Lanterns Paper Boats']);
		expect(networkSearches).toEqual([
			'The Paper Lanterns Glass Harbour',
			'Glass Harbour',
			'The Paper Lanterns Paper Boats',
			'Glass Harbour Paper Boats'
		]);
	});

	it('is looked for by its track when the list expires during the grab', async () => {
		const releaseGuid = row(await trackList(), 'slskd-');
		vi.spyOn(blocklistService, 'isBlocklisted').mockImplementation(async () => {
			later(16);
			return { blocked: false } as never;
		});

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });
		expect(networkSearches).toHaveLength(2);
	});

	it('does not keep a later list from asking the network (control)', async () => {
		await trackList();
		shared = [{ username: 'newpeer', filename: FILE, length: 60 }];

		const list = await trackList();

		expect(networkSearches).toHaveLength(2);
		expect(list.map(({ indexerName }) => indexerName)).toContain('slskd · newpeer');
	});

	it('is not asked for when the picked row is from an indexer', async () => {
		const releaseGuid = row(await trackList(), SINGLE);
		const search = vi.spyOn(soulseekSearchService, 'searchForTrack');

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });

		expect(search).not.toHaveBeenCalled();
	});

	it('goes to a folder of its own, so the next song does not bring it in again', async () => {
		const take = async (trackId: string, song: string, track: number) => {
			shared = [{ username: 'examplepeer', filename: `Mix\\${song}.flac`, length: LENGTHS[song] }];
			const releaseGuid = row(await trackList(trackId), 'slskd-');
			const { data } = await grab({ releaseGuid, trackId });
			const folder = join(base, 'complete', batches.at(-1)!.options.destination);
			await write(folder, [{ song, track }]);
			return importDownload(data.queueId, folder);
		};
		await take('track-2', 'Paper Boats', 2);
		expect(await library()).toEqual(['track-2: Paper Boats, 16 bit']);
		await rm(join(albumFolder, '02 - Paper Boats.wav'));
		testDb.db.delete(schema.trackFiles).run();

		await take('track-3', 'Glass Harbour', 3);

		expect(await library()).toEqual(['track-3: Glass Harbour, 16 bit']);
	});

	it('makes one folder of a song with a slash in its title', async () => {
		testDb.db
			.update(schema.tracks)
			.set({ title: 'Paper / Boats' })
			.where(eq(schema.tracks.id, 'track-2'))
			.run();
		const releaseGuid = row(await trackList(), 'slskd-');

		expect(await grab({ releaseGuid, trackId: 'track-2' })).toMatchObject({ status: 201 });

		const { destination } = batches[0].options;
		expect(destination).toMatch(/^The Paper Lanterns - Paper .*Boats/);
		expect(destination).not.toContain('/');
	});

	it('does not share that folder with a second copy of the song', async () => {
		for (const username of ['peerone', 'peertwo']) {
			shared = [{ username, filename: FILE, length: 60 }];
			await grab({ releaseGuid: row(await trackList(), 'slskd-'), trackId: 'track-2' });
			testDb.db.delete(schema.downloadQueue).run();
		}

		const [first, second] = batches.map(({ options }) => options.destination);
		expect(first).toMatch(/^The Paper Lanterns - Paper Boats/);
		expect(second).toMatch(/^The Paper Lanterns - Paper Boats/);
		expect(second).not.toBe(first);
	});

	it.each(['other-track', 'no-such-track'])(
		'keeps the album folder for an album of files when the grab names %s (control)',
		async (trackId) => {
			shared = TRACKS.map((song, index) => ({
				username: 'examplepeer',
				filename: `Glass Harbour\\0${index + 1} ${song}.flac`,
				length: LENGTHS[song]
			}));
			const releaseGuid = row(await listOf(albumSearch, 'album-1'), 'slskd-');
			// The list expires during the grab, so the files are looked up again.
			vi.spyOn(blocklistService, 'isBlocklisted').mockImplementation(async () => {
				later(16);
				return { blocked: false } as never;
			});

			expect(await grab({ releaseGuid, trackId })).toMatchObject({ status: 201 });

			expect(batches[0].options.destination).toBe('The Paper Lanterns - Glass Harbour');
			expect(batches[0].files).toHaveLength(3);
		}
	);

	it('leaves the folder of a grab from the album list alone (control)', async () => {
		shared = TRACKS.map((song, index) => ({
			username: 'examplepeer',
			filename: `Glass Harbour\\0${index + 1} ${song}.flac`,
			length: LENGTHS[song]
		}));
		const list = await listOf(albumSearch, 'album-1');

		expect(await grab({ releaseGuid: row(list, 'slskd-') })).toMatchObject({ status: 201 });

		expect(batches[0].options.destination).toBe('The Paper Lanterns - Glass Harbour');
	});
});

describe('the import of a single from the list of a track', () => {
	const others: Song[] = [
		{ song: 'Opening Bell', track: 1 },
		{ song: 'Glass Harbour', track: 3 }
	];

	async function importSingle(held: Song[], single: Song, title = SINGLE) {
		if (held.length > 0) {
			await write(albumFolder, held);
			await musicImportService.adoptFolder('album-1', albumFolder);
		}
		releases = [release(title)];
		const releaseGuid = row(await trackList(), title);
		const { status, data } = await grab({ releaseGuid, trackId: 'track-2' });
		expect(status).toBe(201);
		const folder = join(base, 'complete', 'single');
		await write(folder, [single]);
		return importDownload(data.queueId, folder).then(
			() => 'imported',
			(error: Error) => error.message
		);
	}

	it.each([1, 2])('files it under its own track in an empty album, numbered %i', async (track) => {
		expect(await importSingle([], { song: 'Paper Boats', track, bits: 24 })).toBe('imported');

		expect(await library()).toEqual(['track-2: Paper Boats, 24 bit']);
		expect(queue()).toMatchObject([{ status: 'imported', isUpgrade: false }]);
	});

	it.each([1, 2])('fills the gap and keeps the other songs, numbered %i', async (track) => {
		expect(await importSingle(others, { song: 'Paper Boats', track, bits: 24 })).toBe('imported');

		expect(await library()).toEqual([
			'track-1: Opening Bell, 16 bit',
			'track-2: Paper Boats, 24 bit',
			'track-3: Glass Harbour, 16 bit'
		]);
	});

	it('replaces a worse file of the same song', async () => {
		const held = [...others, { song: 'Paper Boats', track: 2 }];

		expect(await importSingle(held, { song: 'Paper Boats', track: 2, bits: 24 })).toBe('imported');

		expect(await library()).toEqual([
			'track-1: Opening Bell, 16 bit',
			'track-2: Paper Boats, 24 bit',
			'track-3: Glass Harbour, 16 bit'
		]);
	});

	it('replaces nothing when its number is the one of another song', async () => {
		const held: Song[] = [...others, { song: 'Paper Boats', track: 2 }];

		expect(await importSingle(held, { song: 'Paper Boats', track: 1, bits: 24 })).toBe(
			'The better files of this release are other songs than the files they would replace'
		);

		expect(await library()).toEqual([
			'track-1: Opening Bell, 16 bit',
			'track-2: Paper Boats, 16 bit',
			'track-3: Glass Harbour, 16 bit'
		]);
	});

	it('replaces nothing when the album has the song in a better quality', async () => {
		const held: Song[] = [...others, { song: 'Paper Boats', track: 2, bits: 24 }];

		expect(await importSingle(held, { song: 'Paper Boats', track: 2, bits: 24 })).toBe(
			'The release is not better than the files the album already has'
		);

		expect(await library()).toContain('track-2: Paper Boats, 24 bit');
	});
});

describe('what is asked of the indexer and of Soulseek', () => {
	const ALBUM = 'The Paper Lanterns Glass Harbour';
	const TRACK = 'The Paper Lanterns Paper Boats';
	const ARTIST = 'The Paper Lanterns';
	const LADDER = [ALBUM, 'Glass Harbour'];
	const album = { id: 'album-1', title: 'Glass Harbour', artistName: ARTIST };

	it.each<[string, () => Promise<unknown>, { indexer: string[]; soulseek: string[] }]>([
		[
			'the list of an album and a grab from it',
			async () => grab({ releaseGuid: row(await listOf(albumSearch, 'album-1'), ALBUM_RIP) }),
			{ indexer: [ALBUM], soulseek: LADDER }
		],
		[
			'the list of an artist and a grab from it',
			async () => grab({ releaseGuid: row(await listOf(artistSearch, 'artist-1'), ALBUM_RIP) }),
			{ indexer: [ARTIST, ALBUM], soulseek: [] }
		],
		['"grab the best"', () => grab({}), { indexer: [ALBUM], soulseek: [] }],
		[
			'the automatic search',
			() => settle(() => autoSearchAlbum(album)),
			{ indexer: [ALBUM], soulseek: [] }
		],
		[
			'the automatic search that finds nothing',
			() => {
				releases = [];
				return settle(() => autoSearchAlbum(album));
			},
			{ indexer: [ALBUM, ALBUM], soulseek: LADDER }
		],
		[
			'the search for missing albums',
			() => settle(() => searchMissingMusic()),
			{ indexer: [ALBUM], soulseek: [] }
		],
		[
			'the search for upgrades',
			async () => {
				await write(albumFolder, [{ song: 'Opening Bell', track: 1 }]);
				await musicImportService.adoptFolder('album-1', albumFolder);
				return settle(() => searchMusicUpgrades());
			},
			{ indexer: [ALBUM], soulseek: [] }
		],
		[
			'Retry',
			async () => {
				const { data } = await grab({});
				testDb.db.update(schema.downloadQueue).set({ status: 'failed' }).run();
				asked = [];
				return api.post(retryRoute.POST, {}, { params: { id: data.queueId! } });
			},
			{ indexer: [], soulseek: [] }
		]
	])('is for %s the same as before (control)', async (_, act, expected) => {
		await act();

		expect({ indexer: asked, soulseek: networkSearches }).toEqual(expected);
	});

	it('is for a grab from the list of a track nothing more than for the list', async () => {
		const releaseGuid = row(await trackList(), SINGLE);
		const listed = { indexer: [...asked], soulseek: [...networkSearches] };
		expect(listed.indexer).toEqual([TRACK]);

		await grab({ releaseGuid, trackId: 'track-2' });

		expect({ indexer: asked, soulseek: networkSearches }).toEqual(listed);
	});
});
