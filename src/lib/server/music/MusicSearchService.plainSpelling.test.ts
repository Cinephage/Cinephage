import { dirname, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '#lib/server/db/schema.js';
import { YamlDefinitionLoader } from '#lib/server/indexers/loader/YamlDefinitionLoader.js';
import { UnifiedIndexer } from '#lib/server/indexers/runtime/UnifiedIndexer.js';
import { SearchOrchestrator } from '#lib/server/indexers/search/SearchOrchestrator.js';
import type { IIndexer } from '#lib/server/indexers/types/index.js';
import {
	clearTestDb,
	createTestDb,
	destroyTestDb,
	type TestDatabase
} from '../../../test/db-helper.js';
import type { MusicQualityProfile } from './parse-release.js';

/**
 * Some indexers match the words of a query letter by letter, so a release that
 * leaves the accents out is only found when asked for that way. The real search
 * orchestration and the real newznab definition run here; only the answers of
 * the server are made up, and it matches literally.
 */
const testDb: TestDatabase = createTestDb();

const search = vi.hoisted(() => vi.fn());
const soulseek = vi.hoisted(() => ({ present: false, search: vi.fn() }));
const isBlocklisted = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({ search, getIndexer: async () => undefined })
}));
vi.mock('#lib/server/indexers/status/index.js', () => ({
	getPersistentStatusTracker: () => ({
		initialize: vi.fn(),
		recordSuccess: vi.fn(),
		recordFailure: vi.fn(),
		recordQuotaExceeded: vi.fn(),
		getStatusSync: () => ({ priority: 25, isEnabled: true })
	})
}));
vi.mock('#lib/server/blocklist/BlocklistService.js', () => ({
	blocklistService: {
		getBlockedIdentifiers: async () => ({ blockedHashes: new Set(), blockedTitles: new Set() }),
		isBlocklisted
	}
}));
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientForProtocol: async () => (soulseek.present ? {} : null)
	})
}));
vi.mock('./soulseek/SoulseekSearch.js', () => ({
	soulseekSearchService: { searchForAlbum: soulseek.search, searchForTrack: soulseek.search }
}));
vi.mock('./MusicProfileService.js', () => ({
	musicProfileService: {
		resolveForAlbum: () => PROFILE,
		resolveForArtist: () => PROFILE
	}
}));

// The lists a person opens, through the routes that serve them.
const albumList = await import('../../../routes/api/music/albums/[id]/search/+server.js');
const trackList = await import('../../../routes/api/music/tracks/[id]/search/+server.js');
const artistList = await import('../../../routes/api/music/artists/[id]/releases/+server.js');
const { musicGrabService } = await import('./MusicGrabService.js');
const { autoSearchAlbum } = await import('./MusicAutoSearch.js');
const { searchMissingMusic } = await import('./MusicMonitoringSearch.js');

const PROFILE: MusicQualityProfile = {
	id: 'lossless-first',
	name: 'Lossless first',
	allowFallback: true,
	formatScores: {},
	tiers: [
		{ label: 'FLAC', formats: ['flac'] },
		{ label: 'MP3', formats: ['mp3'] }
	]
};

/** The releases the made-up servers hold, unless one has a shelf of its own. */
let stored: string[] = [];
let shelves = new Map<string, string[]>();
/** Release names filed under movies instead of audio. */
let filedAsMovie: string[] = [];
/** The guid the servers give a release, which can be a link with the API key in it. */
let guidOf: (title: string) => string;
/** What happens to the next requests for a text, in place of an answer. */
let failures: Array<{ q: string; how: 'unavailable' | 'error' | 'silent' }> = [];
/** The text of every search and of every HTTP request. */
let searched: string[] = [];
let requested: string[] = [];
let indexers: IIndexer[] = [];
let orchestrator: SearchOrchestrator;
let timeoutMs: number | undefined;

const words = (text: string) => text.toLowerCase().split(/[\s._-]+/);

/** All words of the query have to be words of the release name, as they are. */
function literalServer(url: string, init?: RequestInit): Promise<Response> {
	const params = new URL(url).searchParams;
	const q = params.get('q') ?? '';
	requested.push(q);

	const failure = failures.find((entry) => entry.q === q);
	if (failure) {
		failures.splice(failures.indexOf(failure), 1);
		if (failure.how === 'silent') {
			return new Promise((_, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new Error('Request aborted')));
			});
		}
		const status = failure.how === 'unavailable' ? 503 : 400;
		return Promise.resolve(new Response('', { status, headers: { 'Retry-After': '0' } }));
	}

	const limit = Number(params.get('limit') ?? 100);
	const offset = Number(params.get('offset') ?? 0);
	const items = (shelves.get(new URL(url).hostname) ?? stored)
		.filter((title) => words(q).every((word) => words(title).includes(word)))
		.slice(offset, offset + limit)
		.map((title) => {
			const link = `https://indexer.test/${encodeURIComponent(title)}.nzb`;
			const category = filedAsMovie.includes(title) ? 2000 : 3000;
			return `<item><title>${title}</title><guid>${guidOf(title)}</guid><link>${link}</link>
<pubDate>Mon, 06 Oct 2025 12:00:00 +0000</pubDate>
<enclosure url="${link}" length="1000" type="application/x-nzb"/>
<newznab:attr name="category" value="${category}"/></item>`;
		});
	return Promise.resolve(
		new Response(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
<channel>${items.join('')}</channel></rss>`)
	);
}

async function createIndexer(): Promise<IIndexer> {
	const path = resolve('data/indexers/definitions/newznab.yaml');
	const loaded = await new YamlDefinitionLoader(dirname(path)).loadOne(path);
	// A host per indexer: the host rate limiter is shared by the whole process.
	const id = crypto.randomUUID();
	return new UnifiedIndexer({
		record: {
			id,
			name: 'Literal',
			definitionId: 'newznab',
			baseUrl: `https://${id}.test`,
			isBuiltIn: false,
			enabled: true,
			upstreamEnabled: null,
			orphaned: false,
			alternateUrls: null,
			priority: 25,
			enableAutomaticSearch: true,
			enableInteractiveSearch: true,
			enableReleaseFeed: true,
			settings: null,
			protocolSettings: null,
			cachedCategories: null,
			additionalCategories: null,
			rateLimitPerMinute: null,
			dailyRequestLimit: null,
			dailyGrabLimit: null,
			createdAt: null,
			updatedAt: null
		},
		definition: loaded!.definition,
		settings: { apikey: 'secret-key' },
		rateLimit: { requests: 1000, periodMs: 60_000 }
	});
}

/** A stored album with one track. */
function addAlbum(
	artist: string,
	title: string,
	options: { track?: string; hasFile?: boolean; streamSource?: string } = {}
) {
	testDb.db.insert(schema.artists).values({ id: 'artist', name: artist }).run();
	testDb.db.insert(schema.mediaItems).values({ id: 'item', kind: 'album', title }).run();
	testDb.db
		.insert(schema.albums)
		.values({
			id: 'album',
			mediaItemId: 'item',
			artistId: 'artist',
			title,
			hasFile: options.hasFile ?? false,
			streamSource: options.streamSource ?? null
		})
		.run();
	testDb.db
		.insert(schema.tracks)
		.values({ id: 'track', albumId: 'album', title: options.track ?? title })
		.run();
	return { id: 'album', title, artistName: artist };
}

const byHand = {
	album: { route: albumList.POST, id: 'album' },
	track: { route: trackList.POST, id: 'track' },
	artist: { route: artistList.POST, id: 'artist' }
};

/** What the route behind a list a person opens answers. */
async function opened(kind: keyof typeof byHand = 'album') {
	const { route, id } = byHand[kind];
	const event = { params: { id }, locals: { user: { role: 'admin' } } };
	const response = await route(event as never);
	return (await response.json()) as {
		candidates: Array<{ title: string; guid: string; accepted: boolean }>;
		meta: { indexerResults: Record<string, { error?: string }> };
	};
}

async function listed(kind: keyof typeof byHand = 'album'): Promise<string[]> {
	const result = await opened(kind);
	return result.candidates.map((candidate) => candidate.title).sort();
}

const grab = vi.spyOn(musicGrabService, 'grabAlbum');

/** The release the automatic search took, or null. */
async function taken(
	album: Parameters<typeof autoSearchAlbum>[0],
	options?: Parameters<typeof autoSearchAlbum>[1]
): Promise<string | null> {
	grab.mockResolvedValueOnce({ title: 'grabbed', size: 1 } as never);
	const result = await autoSearchAlbum(album, options);
	return result.grabbed ? grab.mock.calls.at(-1)![1]!.candidate!.title : null;
}

beforeEach(async () => {
	clearTestDb(testDb);
	stored = [];
	shelves = new Map();
	filedAsMovie = [];
	guidOf = (title) => title;
	failures = [];
	searched = [];
	requested = [];
	timeoutMs = undefined;
	soulseek.present = false;
	soulseek.search.mockReset();
	isBlocklisted.mockReset();
	grab.mockReset();
	vi.stubGlobal('fetch', vi.fn(literalServer));

	indexers = [await createIndexer()];
	orchestrator = new SearchOrchestrator();
	search.mockReset();
	search.mockImplementation((criteria, options) => {
		searched.push(criteria.query);
		return orchestrator.search(indexers, criteria, {
			...options,
			respectBackoff: false,
			...(timeoutMs ? { timeout: timeoutMs } : {})
		});
	});
});

afterEach(() => vi.unstubAllGlobals());
afterAll(() => destroyTestDb(testDb));

const ARTIST = 'Zoë Märkel';
const ACCENTED = 'Zoë.Märkel-Éclats-2020-MP3';
const PLAIN = 'Zoe.Markel-Eclats-2020-MP3';
const ASKED = 'Zoë Märkel Éclats';
const RESPELLED = 'zoe markel eclats';

describe.each([
	['album', ASKED, RESPELLED],
	['track', ASKED, RESPELLED],
	['artist', ARTIST, 'zoe markel']
] as const)('%s search by hand for a name with accents', (kind, asWritten, plain) => {
	beforeEach(() => addAlbum(ARTIST, 'Éclats'));

	it('asks again without accents when nothing came back, and lists the release', async () => {
		stored = [PLAIN];

		expect(await listed(kind)).toEqual([PLAIN]);
		expect(searched).toEqual([asWritten, plain]);
		expect(requested).toEqual([asWritten, plain]);
	});

	it('asks once when the name as written finds the release (control)', async () => {
		stored = [ACCENTED, PLAIN];

		expect(await listed(kind)).toEqual([ACCENTED]);
		expect(searched).toEqual([asWritten]);
		expect(requested).toEqual([asWritten]);
	});
});

describe('the second spelling', () => {
	it('is made from the cleaned text of the album and of the track', async () => {
		addAlbum(ARTIST, 'Éclats: Nord', { track: 'Lumière' });

		await listed('album');
		await listed('track');

		expect(searched).toEqual([
			'Zoë Märkel Éclats Nord',
			'zoe markel eclats nord',
			'Zoë Märkel Lumière',
			'zoe markel lumiere'
		]);
	});

	it.each([
		['Zoe Markel', 'Eclats'],
		['Край', 'ガラス'],
		['하늘', 'Ёлка']
	])('does not exist for %s, "%s", which is asked once (control)', async (artist, title) => {
		const album = addAlbum(artist, title);

		await listed('album');

		expect(searched).toEqual([`${artist} ${title}`]);
		searched = [];
		expect(await taken(album)).toBeNull();
		// The automatic search asks twice, for the sake of Soulseek.
		expect(searched).toEqual([`${artist} ${title}`, `${artist} ${title}`]);
	});

	it('is asked when nothing but the stream of the built-in library indexer came back', async () => {
		addAlbum(ARTIST, 'Éclats');
		stored = [PLAIN];
		const ask = search.getMockImplementation()!;
		search.mockImplementation(async (criteria, options) => {
			const result = await ask(criteria, options);
			const stream = {
				guid: 'stream-music-album',
				title: `${ARTIST} - Éclats (2020) [Streaming]`,
				downloadUrl: 'stream://music/album/album',
				publishDate: new Date(),
				size: 100,
				indexerId: 'library',
				indexerName: 'Cinephage Library',
				protocol: 'streaming' as const,
				categories: [3000]
			};
			return {
				...result,
				releases: [...result.releases, stream],
				indexerResults: [
					...result.indexerResults,
					{
						indexerId: 'library',
						indexerName: 'Cinephage Library',
						results: [stream],
						searchTimeMs: 1
					}
				]
			};
		});

		expect(await listed()).toContain(PLAIN);
		expect(searched).toEqual([ASKED, RESPELLED]);
	});

	it.each([
		['the profile rejects', 'Zoë.Märkel-Éclats-2020-OPUS'],
		['is of another album', 'Zoë.Märkel-Éclats-Autre.Chose-2020-MP3']
	])('is not asked when the answer holds a release that %s', async (_, release) => {
		addAlbum(ARTIST, 'Éclats');
		stored = [release, 'Zoe.Markel-Eclats-2020-FLAC'];

		await listed('album');

		expect(searched).toEqual([ASKED]);
	});

	it('is not asked when the only release is filed under another category', async () => {
		addAlbum(ARTIST, 'Éclats');
		stored = [ACCENTED, PLAIN];
		filedAsMovie = [ACCENTED];

		expect(await listed('album')).toEqual([]);
		expect(searched).toEqual([ASKED]);
	});

	it('is not asked when the answer comes from the cache', async () => {
		addAlbum(ARTIST, 'Éclats');
		stored = [ACCENTED, PLAIN];
		filedAsMovie = [ACCENTED];
		await listed('album');

		expect(await listed('album')).toEqual([]);
		expect(searched).toEqual([ASKED, ASKED]);
		expect(requested).toEqual([ASKED]);
	});

	it('is not asked when a second indexer holds a release for the name as written', async () => {
		addAlbum(ARTIST, 'Éclats');
		stored = [PLAIN];
		const other = await createIndexer();
		shelves.set(new URL(other.baseUrl).hostname, [ACCENTED]);
		indexers.push(other);

		expect(await listed('album')).toEqual([ACCENTED]);
		expect(searched).toEqual([ASKED]);
	});

	it('is not asked when a second indexer fails', async () => {
		addAlbum(ARTIST, 'Éclats');
		stored = [PLAIN];
		indexers.push(await createIndexer());
		// Both are asked at once, and one of the two requests gets the refusal.
		failures = [{ q: ASKED, how: 'error' }];

		expect(await listed('album')).toEqual([]);
		expect(searched).toEqual([ASKED]);
	});

	it.each([
		['one more when nothing is there at all', [], [ASKED, RESPELLED], [ASKED, RESPELLED]],
		[
			'a further page on top when the plain answer is long',
			Array.from({ length: 250 }, (_, i) => `${PLAIN}-${i}`),
			[ASKED, RESPELLED],
			[ASKED, RESPELLED, RESPELLED]
		],
		[
			'nothing when the answer as written is long',
			Array.from({ length: 250 }, (_, i) => `${ACCENTED}-${i}`),
			[ASKED],
			[ASKED, ASKED]
		]
	])('costs %s', async (_, releases, searchTexts, requestTexts) => {
		addAlbum(ARTIST, 'Éclats');
		stored = releases;

		await listed('album');

		expect(searched).toEqual(searchTexts);
		expect(requested).toEqual(requestTexts);
	});

	it('costs the pages of a common word for a name of one letter', async () => {
		addAlbum('Ø', 'Nattlys');
		stored = Array.from({ length: 300 }, (_, i) => `Quarry.Act-O.Kelpie.${i}-2020-MP3`);

		expect(await listed('artist')).toEqual([]);
		expect(requested).toEqual(['Ø', 'o', 'o']);
	});
});

describe('a failure of the search as written', () => {
	const unavailable = [
		{ q: ASKED, how: 'unavailable' as const },
		{ q: ASKED, how: 'unavailable' as const },
		{ q: ASKED, how: 'unavailable' as const }
	];
	const silent = [{ q: ASKED, how: 'silent' as const }];
	const OTHER = 'Zoe.Markel-Eclats-Live-2019-OPUS';

	it.each([
		['HTTP 503 on every try', unavailable, 3, undefined],
		['no answer in time', silent, 1, 200]
	])('(%s) leaves the next searches as they were', async (_, how, tries, timeout) => {
		const album = addAlbum(ARTIST, 'Éclats');
		stored = [ACCENTED, OTHER];
		failures = [...how];
		timeoutMs = timeout;

		expect(await taken(album)).toBe(ACCENTED);
		expect(await listed('album')).toEqual([ACCENTED]);
		expect(searched).toEqual([ASKED, ASKED, ASKED]);
		expect(requested).toEqual(Array(tries + 1).fill(ASKED));
	});

	it('gives an empty list by hand, without a second spelling', async () => {
		addAlbum(ARTIST, 'Éclats');
		stored = [PLAIN];
		failures = [{ q: ASKED, how: 'error' }];

		expect(await listed('album')).toEqual([]);
		expect(searched).toEqual([ASKED]);
	});
});

describe('a failure of the second spelling', () => {
	beforeEach(() => {
		addAlbum(ARTIST, 'Éclats');
		stored = [PLAIN];
	});

	it('leaves the answer of the search as written', async () => {
		failures = [{ q: RESPELLED, how: 'error' }];

		const result = await opened();

		expect(result.candidates).toEqual([]);
		expect(Object.values(result.meta.indexerResults).map((entry) => entry.error)).toEqual([
			undefined
		]);
		expect(searched).toEqual([ASKED, RESPELLED]);
	});

	it('does not fail the list when it cannot be run at all', async () => {
		const run = search.getMockImplementation()!;
		search.mockImplementationOnce(run).mockRejectedValueOnce(new Error('broken'));

		expect(await listed('album')).toEqual([]);
		expect(search).toHaveBeenCalledTimes(2);
	});
});

/** How often every indexer was asked for each text. */
let perHost: Map<string, string[]>;

async function twoIndexers() {
	indexers.push(await createIndexer());
	perHost = new Map();
	vi.stubGlobal(
		'fetch',
		vi.fn((url: string, init?: RequestInit) => {
			const host = new URL(url).hostname;
			perHost.set(host, [...(perHost.get(host) ?? []), new URL(url).searchParams.get('q')!]);
			return literalServer(url, init);
		})
	);
}

const wantsMonitoring = () => {
	testDb.db.update(schema.albums).set({ monitored: true }).run();
	testDb.db.update(schema.artists).set({ monitored: true }).run();
};

// The plain words also find the releases of other acts, and one taken for a
// missing album keeps the right one from ever being searched for again.
describe('the automatic search never asks without accents (control)', () => {
	it.each([
		['Søn', 'Glass Harbour', 'Son-Glass.Harbour-2020-MP3'],
		['Søn', 'Glass Harbour', 'Other.Act-Glass.Harbour.feat.Son-2020-MP3'],
		['Bjørn', 'Glass Harbour', 'Bjorn.Otherton-Glass.Harbour-2020-MP3'],
		['Zoë', 'Glass Harbour', 'Zoe.Other-Glass.Harbour-2020-MP3'],
		['Zoë', 'Été', 'Zoe.Other-Ete-2020-MP3'],
		['Zoë', 'Zoë', 'Zoe-Zoe-2020-MP3'],
		['Zoë', 'Zoë', 'Zoe-Debut-2020-MP3'],
		['Øy', 'Glass Harbour', 'Some.Band-Oy.Glass.Harbour-2020-MP3'],
		['Ø', 'Glass Harbour', 'Some.Band.O-Glass.Harbour-2020-MP3'],
		['Ø', 'Glass Harbour', 'Some.Band-Glass.Harbour.O-2020-MP3'],
		[ARTIST, 'Éclats', PLAIN]
	])('for %s, "%s", takes nothing when only %s is there', async (artist, title, release) => {
		const album = addAlbum(artist, title);
		stored = [release];
		await twoIndexers();

		expect(await taken(album)).toBeNull();
		expect(grab).not.toHaveBeenCalled();
		// Once for the indexers and once more for the sake of Soulseek.
		const asked = `${artist} ${title}`;
		expect([...perHost.values()]).toEqual([
			[asked, asked],
			[asked, asked]
		]);
	});

	it('takes the right release the day it is posted', async () => {
		addAlbum('Søn', 'Glass Harbour');
		wantsMonitoring();
		grab.mockResolvedValue({ title: 'grabbed', size: 1 } as never);
		const day = async () => {
			await twoIndexers();
			await searchMissingMusic(undefined, { ignoreCooldown: true });
			return grab.mock.calls.map((call) => call[1]!.candidate!.title);
		};

		stored = ['Son-Glass.Harbour-2020-MP3'];
		expect(await day()).toEqual([]);
		expect(requested).toEqual(Array(4).fill('Søn Glass Harbour'));

		indexers = [];
		indexers.push(await createIndexer());
		stored = ['Son-Glass.Harbour-2020-MP3', 'Søn-Glass.Harbour-2020-MP3'];
		expect(await day()).toEqual(['Søn-Glass.Harbour-2020-MP3']);
	});

	it('does not ask so for an upgrade either', async () => {
		const album = addAlbum(ARTIST, 'Éclats', { hasFile: true });
		stored = ['Zoe.Markel-Eclats-2020-FLAC'];

		expect(await taken(album, { betterThanTier: 1 })).toBeNull();
		expect(searched).toEqual([ASKED]);
	});
});

describe('a grab of a release the plain spelling listed', () => {
	beforeEach(async () => {
		addAlbum(ARTIST, 'Éclats');
		await twoIndexers();
		stored = [PLAIN];
		expect(await listed('album')).toContain(PLAIN);
		searched = [];
		perHost.clear();
		grab.mockRestore();
		// The blocklist check is the first thing a grab does with the release it
		// found, so this refusal shows that it was found.
		isBlocklisted.mockResolvedValue({ blocked: true, reason: 'found, then stopped' });
	});

	const picked = (releaseGuid = PLAIN) => musicGrabService.grabAlbum('album', { releaseGuid });

	it('finds it, and asks each indexer once more as written', async () => {
		await expect(picked()).rejects.toThrow('found, then stopped');
		expect(searched).toEqual([ASKED, RESPELLED]);
		// The plain answer is still in the cache.
		expect([...perHost.values()]).toEqual([[ASKED], [ASKED]]);
	});

	it('finds it when one indexer fails at the grab', async () => {
		failures = [{ q: ASKED, how: 'error' }];

		await expect(picked()).rejects.toThrow('found, then stopped');
		expect(searched).toEqual([ASKED, RESPELLED]);
	});

	it('finds it when a release for the name as written has appeared since', async () => {
		stored = [ACCENTED, PLAIN];

		await expect(picked()).rejects.toThrow('found, then stopped');
		expect(searched).toEqual([ASKED, RESPELLED]);
	});

	it('does not ask without accents when the answer as written holds it', async () => {
		stored = [ACCENTED, PLAIN];

		await expect(picked(ACCENTED)).rejects.toThrow('found, then stopped');
		expect(searched).toEqual([ASKED]);
	});

	it('does not ask without accents when the list redacted the key in the guid', async () => {
		stored = [ACCENTED, PLAIN];
		guidOf = (title) => `https://indexer.test/${encodeURIComponent(title)}?apikey=secret-key`;
		orchestrator = new SearchOrchestrator();
		const { candidates } = await opened();
		const { guid } = candidates.find(({ title }) => title === ACCENTED)!;
		expect(guid).not.toContain('secret-key');
		searched = [];

		await expect(picked(guid)).rejects.toThrow('found, then stopped');
		expect(searched).toEqual([ASKED]);
	});

	it.each([
		['nothing is there as written', [PLAIN]],
		['other releases are there', [ACCENTED, PLAIN]]
	])('still refuses a release neither spelling returns, when %s', async (_, releases) => {
		stored = releases;

		await expect(picked('gone')).rejects.toThrow('No release passed');
		expect(searched).toEqual([ASKED, RESPELLED]);
	});

	it('refuses it as before when the second search cannot be run', async () => {
		const run = search.getMockImplementation()!;
		search.mockImplementationOnce(run).mockRejectedValueOnce(new Error('broken'));

		await expect(picked()).rejects.toThrow('No release passed');
	});

	it('asks only as written for a release Soulseek listed', async () => {
		soulseek.present = true;
		soulseek.search.mockResolvedValue({ candidates: [] });

		await expect(picked('slskd-1')).rejects.toThrow('No release passed');
		expect(searched).toEqual([ASKED]);
	});

	it('asks only as written when no release is named', async () => {
		await expect(musicGrabService.grabAlbum('album')).rejects.toThrow('No release passed');
		expect(searched).toEqual([ASKED]);
	});
});
