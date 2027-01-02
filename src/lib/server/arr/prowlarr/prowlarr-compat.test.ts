import { beforeEach, describe, expect, it, vi } from 'vitest';
import { XMLParser } from 'fast-xml-parser';
import { createTestDb, type TestDatabase } from '../../../../test/db-helper.js';
import { settings } from '#lib/server/db/schema.js';
import type { ReleaseResult } from '#lib/server/indexers/types/index.js';

const testDb: TestDatabase = createTestDb();
vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	}
}));

const PASSKEY = 'passkey=s3cret';
const books = { categories: new Map([[7000, 'Books'], [7020, 'Books/EBook']]) }; // prettier-ignore
const films = { categories: new Map([[2000, 'Movies'], [2040, 'Movies/HD']]) }; // prettier-ignore

const config = (id: string, more: object = {}) => ({
	id,
	name: id.toUpperCase(),
	definitionId: id,
	baseUrl: `https://${id}.test/`,
	enabled: true,
	enableAutomaticSearch: true,
	protocol: 'torrent',
	priority: 25,
	settings: { apikey: 'hidden-key' },
	torrentSettings: { seedRatio: '1.5', seedTime: 600 },
	...more
});
let configs: ReturnType<typeof config>[];
const search = vi.fn();
const downloadTorrent = vi.fn();
const isDailyLimitReached = vi.fn();
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		getIndexers: async () => configs,
		getIndexer: async () => undefined,
		getUnifiedDefinition: (id: string) => ({ name: `Site ${id}`, type: 'private' }),
		getDefinitionCapabilities: (id: string) => (id === 'films' ? films : books),
		getIndexerInstance: async () => ({
			isDailyLimitReached,
			downloadTorrent,
			accessType: 'private'
		}),
		search
	})
}));
const canUse = vi.fn();
vi.mock('#lib/server/indexers/status/index.js', () => ({
	getPersistentStatusTracker: () => ({
		canUse,
		getWaitTime: () => 30_000,
		getStatusSync: () => ({
			disabledUntil: new Date('2030-01-01T00:00:00Z'),
			lastFailure: new Date('2029-12-31T23:59:00Z')
		})
	})
}));

const release = (indexerId: string, more: Partial<ReleaseResult> = {}): ReleaseResult => ({
	guid: `https://${indexerId}.test/dl/1?${PASSKEY}`,
	title: 'Tom & Jerry \u0001- Été [EPUB]',
	downloadUrl: `https://${indexerId}.test/dl/1?${PASSKEY}`,
	commentsUrl: `https://${indexerId}.test/details/1`,
	publishDate: new Date('2026-12-01T00:00:00Z'),
	size: 1000,
	indexerId,
	indexerName: indexerId,
	protocol: 'torrent',
	categories: [7020],
	torrent: { seeders: 5, leechers: 2, grabs: 9, downloadFactor: 0 },
	...more
});
const answers = (...releases: ReleaseResult[]) =>
	search.mockResolvedValue({ releases, indexerResults: [], rejectedIndexers: [] });

type Get = (event: never) => Promise<Response>;
const V1 = '../../../../routes/api/prowlarr/api/v1';
const routes = {
	status: () => import(`${V1}/system/status/+server.js`),
	search: () => import(`${V1}/search/+server.js`),
	indexer: () => import(`${V1}/indexer/+server.js`),
	indexerstatus: () => import(`${V1}/indexerstatus/+server.js`),
	newznab: () => import(`${V1}/indexer/[id]/newznab/+server.js`),
	download: () => import(`${V1}/indexer/[id]/download/+server.js`)
};
async function get(route: keyof typeof routes, query = '', id?: number | string, role = 'admin') {
	const url = new URL(`http://cinephage.lan:3000/x?${query}`);
	const { GET } = (await routes[route]()) as { GET: Get };
	return GET({
		url,
		request: new Request(url, { headers: { host: url.host } }),
		params: { id: String(id) },
		locals: { user: { id: 'u1', role }, apiKey: 'client-key' }
	} as never);
}
const parseXml = async (response: Response) =>
	new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@' }).parse(await response.text());
const idOf = async (name: string): Promise<number> =>
	(await (await get('indexer')).json()).find((indexer: { name: string }) => indexer.name === name)
		.id;
/** What a download client would ask for, given a link of a result. */
const follow = (link: string) => {
	const url = new URL(link);
	return get('download', url.search.slice(1), url.pathname.split('/').at(-2));
};

beforeEach(() => {
	vi.clearAllMocks();
	process.env.BETTER_AUTH_SECRET ??= 'test-secret-of-32-characters-or-more';
	testDb.db.delete(settings).run();
	testDb.db.insert(settings).values({ key: 'arr_compat_enabled', value: 'true' }).run();
	configs = [config('books'), config('films'), config('news', { protocol: 'usenet' })];
	canUse.mockReturnValue(true);
	isDailyLimitReached.mockReturnValue(false);
	answers();
});

describe('access', () => {
	it('is off with the compatibility layer, and for users who are no admin', async () => {
		expect((await get('status', '', undefined, 'user')).status).toBe(403);
		testDb.db.delete(settings).run();
		expect((await get('status')).status).toBe(404);
	});

	it('answers a connection test', async () => {
		expect(await (await get('status')).json()).toMatchObject({ appName: 'Prowlarr' });
	});
});

describe('indexer', () => {
	it('lists the indexers with their categories and seeding goals, and no credential', async () => {
		configs.push(config('library', { protocol: 'streaming' }));
		const text = await (await get('indexer')).text();
		expect(text).not.toContain('hidden-key');
		const list = JSON.parse(text);
		expect(list.map(({ name }: { name: string }) => name)).toEqual(['BOOKS', 'FILMS', 'NEWS']);
		expect(list[0]).toMatchObject({
			enable: true,
			protocol: 'torrent',
			privacy: 'private',
			priority: 25,
			fields: [
				{ name: 'torrentBaseSettings.seedRatio', value: 1.5 },
				{ name: 'torrentBaseSettings.seedTime', value: 600 }
			],
			capabilities: {
				categories: [
					{ id: 7000, name: 'Books', subCategories: [{ id: 7020, name: 'Books/EBook' }] }
				]
			}
		});
	});

	it('shows an indexer kept out of automatic searches as disabled', async () => {
		configs = [config('a', { enableAutomaticSearch: false }), config('b', { enabled: false })];
		const list = await (await get('indexer')).json();
		expect(list.map(({ enable }: { enable: boolean }) => enable)).toEqual([false, false]);
	});

	it('only tells of the categories an admin left to an indexer', async () => {
		configs = [config('books', { additionalCategories: [2000] })];
		expect((await (await get('indexer')).json())[0].capabilities.categories).toEqual([]);
	});

	it('lists those in back-off', async () => {
		expect(await (await get('indexerstatus')).json()).toEqual([]);
		canUse.mockImplementation((id) => id !== 'films');
		expect(await (await get('indexerstatus')).json()).toMatchObject([
			{ indexerId: await idOf('FILMS'), disabledTill: '2030-01-01T00:00:00.000Z' }
		]);
	});
});

describe('search', () => {
	it('asks the indexers that have the category, as an automatic search', async () => {
		await get('search', 'query=dune&categories=7000&type=search');
		expect(search).toHaveBeenCalledWith(
			{
				searchType: 'basic',
				query: 'dune',
				indexerIds: ['books', 'news'],
				categories: [7000, 7020]
			},
			{ searchSource: 'automatic' }
		);
	});

	it.each([
		['indexerIds=-1', ['news']],
		['indexerIds=-2', ['books', 'films']]
	])('understands %s', async (query, asked) => {
		await get('search', `query=dune&${query}`);
		expect(search.mock.calls[0][0].indexerIds).toEqual(asked);
	});

	it('takes ids repeated or separated by commas', async () => {
		const [films, news] = [await idOf('FILMS'), await idOf('NEWS')];
		await get('search', `query=dune&indexerIds=${films},${news}`);
		await get('search', `query=dune&indexerIds=${films}&indexerIds=${news}`);
		expect(search.mock.calls.map(([criteria]) => criteria.indexerIds)).toEqual([
			['films', 'news'],
			['films', 'news']
		]);
	});

	it('asks nobody when no indexer fits, rather than all of them', async () => {
		expect(await (await get('search', 'query=dune&categories=1000')).json()).toEqual([]);
		expect(await (await get('search', 'query=dune&indexerIds=99999')).json()).toEqual([]);
		expect(search).not.toHaveBeenCalled();
	});

	it('refuses a parameter that is no number', async () => {
		expect((await get('search', 'query=dune&categories=books')).status).toBe(400);
	});

	it('returns releases in the shape of Prowlarr, without the passkey', async () => {
		answers(release('books'), release('books', { categories: [2040] }));
		const text = await (await get('search', 'query=dune&categories=7000')).text();
		expect(text).not.toContain('s3cret');
		const list = JSON.parse(text);
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			indexer: 'BOOKS',
			indexerId: await idOf('BOOKS'),
			protocol: 'torrent',
			seeders: 5,
			leechers: 2,
			grabs: 9,
			size: 1000,
			magnetUrl: null,
			indexerFlags: ['freeleech'],
			categories: [{ id: 7020, name: 'Books/EBook' }]
		});
		expect(list[0].downloadUrl).toMatch(/^http:\/\/cinephage\.lan:3000\/.*apikey=client-key/);
	});

	it('gives a Usenet release no seeders, rather than none left', async () => {
		answers(release('news', { protocol: 'usenet', torrent: undefined, seeders: 0, leechers: 0 }));
		const [found] = await (await get('search', 'query=dune')).json();
		expect(found).toMatchObject({ protocol: 'usenet', seeders: null, leechers: null });
	});
});

describe('newznab', () => {
	it('announces its capabilities', async () => {
		const { caps } = await parseXml(await get('newznab', 't=caps', await idOf('BOOKS')));
		expect(caps.searching['tv-search']['@supportedParams']).toBe('q,season,ep');
		expect(caps.categories.category).toMatchObject({ '@id': '7000', subcat: { '@id': '7020' } });
	});

	it('returns a feed any XML parser can read', async () => {
		answers(release('books'));
		const response = await get('newznab', 't=book&q=tom&cat=7000', await idOf('BOOKS'));
		const text = await response.clone().text();
		expect(text).not.toContain('s3cret');
		expect(text).not.toContain('\u0001');
		const { item } = (await parseXml(response)).rss.channel;
		expect(item.title).toBe('Tom & Jerry - Été [EPUB]');
		expect(item.enclosure['@type']).toBe('application/x-bittorrent');
		const attributes = Object.fromEntries(
			item['torznab:attr'].map((a: Record<string, string>) => [a['@name'], a['@value']])
		);
		expect(attributes).toMatchObject({ seeders: '5', peers: '7', downloadvolumefactor: '0' });
	});

	it('states what the tracker asks for, the seeding time in seconds', async () => {
		const torrent = { seeders: 5, leechers: 2, minimumRatio: 1.5, minimumSeedTime: 4320 };
		answers(release('books', { torrent }));
		const text = await (await get('newznab', 't=search&q=tom', await idOf('BOOKS'))).text();
		expect(text).toContain('name="minimumratio" value="1.5"');
		expect(text).toContain('name="minimumseedtime" value="259200"');
	});

	it.each([
		['season=2&ep=5', 'show S02E05'],
		['season=2', 'show S02'],
		['season=2026&ep=01/31', 'show 2026.01.31']
	])('adds %s to the text', async (query, expected) => {
		await get('newznab', `t=tvsearch&q=show&${query}`, await idOf('BOOKS'));
		expect(search.mock.calls[0][0].query).toBe(expected);
	});

	it('pages through the results', async () => {
		answers(...['a', 'b', 'c'].map((title) => release('books', { title })));
		const response = await get('newznab', 't=search&q=x&limit=1&offset=1', await idOf('BOOKS'));
		expect((await parseXml(response)).rss.channel.item.title).toBe('b');
	});

	it.each([
		['', 400],
		['t=search', 400],
		['t=movie&imdbid=tt1', 400],
		['t=nothing&q=x', 400]
	])('refuses "%s" without a search', async (query, status) => {
		expect((await get('newznab', query, await idOf('BOOKS'))).status).toBe(status);
		expect(search).not.toHaveBeenCalled();
	});

	it('tells a client why an indexer cannot be asked', async () => {
		const id = await idOf('BOOKS');
		expect((await get('newznab', 't=search&q=x', 99999)).status).toBe(404);
		canUse.mockReturnValue(false);
		const waiting = await get('newznab', 't=search&q=x', id);
		expect([waiting.status, waiting.headers.get('Retry-After')]).toEqual([429, '30']);
		canUse.mockReturnValue(true);
		isDailyLimitReached.mockReturnValue(true);
		expect((await get('newznab', 't=search&q=x', id)).status).toBe(429);
		configs[0].enabled = false;
		expect((await get('newznab', 't=search&q=x', id)).status).toBe(410);
		expect(search).not.toHaveBeenCalled();
	});

	it('does not pass a failed search off as an empty one', async () => {
		search.mockResolvedValue({
			releases: [],
			indexerResults: [{ error: `Timeout at https://books.test/?${PASSKEY}` }]
		});
		const response = await get('newznab', 't=search&q=x', await idOf('BOOKS'));
		expect(response.status).toBe(500);
		expect(await response.text()).not.toContain('s3cret');
	});
});

describe('download', () => {
	const linkOf = async (indexer: string, more?: Partial<ReleaseResult>) => {
		answers(release(indexer, more));
		const [found] = await (await get('search', 'query=x')).json();
		return (found.downloadUrl ?? found.magnetUrl) as string;
	};

	it('fetches an NZB through its indexer', async () => {
		const link = await linkOf('news', { protocol: 'usenet' });
		downloadTorrent.mockResolvedValue({ success: true, data: Buffer.from('<nzb/>') });
		const response = await follow(link);
		expect(downloadTorrent).toHaveBeenCalledWith(`https://news.test/dl/1?${PASSKEY}`, {
			releaseDetailsUrl: 'https://news.test/details/1'
		});
		expect(response.headers.get('Content-Type')).toBe('application/x-nzb');
		expect(response.headers.get('Content-Disposition')).toContain("filename*=UTF-8''Tom%20%26");
		expect(await response.text()).toBe('<nzb/>');
	});

	it('fetches a torrent through its indexer', async () => {
		const link = await linkOf('books');
		downloadTorrent.mockResolvedValue({ success: true, data: Buffer.from('d4:infoe') });
		const response = await follow(link);
		expect(response.headers.get('Content-Type')).toBe('application/x-bittorrent');
		expect(await response.text()).toBe('d4:infoe');
	});

	it('leads to a magnet', async () => {
		const magnet = `magnet:?xt=urn:btih:${'a'.repeat(40)}`;
		const response = await follow(await linkOf('books', { downloadUrl: magnet }));
		expect([response.status, response.headers.get('Location')]).toEqual([302, magnet]);
	});

	it('fetches no address a client made up, nor the link of another indexer', async () => {
		const link = new URL(await linkOf('books'));
		const id = link.pathname.split('/').at(-2);
		const made = await get('download', 'file=x&link=http%3A%2F%2F127.0.0.1%2F', id);
		const moved = await get('download', link.search.slice(1), await idOf('FILMS'));
		expect([made.status, moved.status]).toEqual([400, 400]);
		expect(downloadTorrent).not.toHaveBeenCalled();
	});

	it('keeps to the daily grab limit', async () => {
		const link = await linkOf('books');
		isDailyLimitReached.mockImplementation((kind) => kind === 'grabs');
		expect((await follow(link)).status).toBe(429);
		expect(downloadTorrent).not.toHaveBeenCalled();
	});

	it('says so when the indexer returns no file', async () => {
		const link = await linkOf('news', { protocol: 'usenet' });
		downloadTorrent.mockResolvedValue({ success: false, error: `403 at https://x/?${PASSKEY}` });
		const response = await follow(link);
		expect(response.status).toBe(502);
		expect(await response.text()).not.toContain('s3cret');
	});
});
