/**
 * An album grab and the music category of the download client. aria2 has no
 * categories, so its dialog shows no field and a stored client may have none.
 * The real grab service, client manager and clients run on a test database;
 * only the calls to the client are mocked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper.js';
import {
	serializeDownloadClientForm,
	type DownloadClientFormState
} from '#lib/components/downloadClients/formSerializer.js';
import { albums, artists, downloadClients, mediaItems } from '#lib/server/db/schema.js';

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

const { musicGrabService } = await import('./MusicGrabService.js');

/** The part of the dialog's state that matters here. */
const form = (musicCategory: string) =>
	({
		name: 'aria2',
		implementation: 'aria2',
		host: 'localhost',
		urlBase: '',
		username: '',
		password: '',
		movieCategory: 'movies',
		tvCategory: 'tv',
		musicCategory
	}) as DownloadClientFormState;

const HASH = '0123456789abcdef0123456789abcdef01234567';

/** Parameters of every `aria2.addUri` call. */
let added: unknown[][];

beforeEach(() => {
	clearTestDb(testDb);
	testDb.db.insert(mediaItems).values({ id: 'item-1', kind: 'album', title: 'Example' }).run();
	testDb.db.insert(artists).values({ id: 'artist-1', name: 'Example Artist' }).run();
	testDb.db
		.insert(albums)
		.values({ id: 'album-1', mediaItemId: 'item-1', artistId: 'artist-1', title: 'Example Album' })
		.run();
	added = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: unknown, init: { body: string }) => {
			const { method, params } = JSON.parse(init.body) as { method: string; params: unknown[] };
			if (method === 'aria2.addUri') added.push(params);
			const result = method === 'aria2.addUri' ? '2089b05ecca3d829' : [];
			return Response.json({ jsonrpc: '2.0', result });
		})
	);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => destroyTestDb(testDb));

function addClient(values: Partial<typeof downloadClients.$inferInsert>) {
	const implementation = values.implementation ?? 'aria2';
	testDb.db
		.insert(downloadClients)
		.values({
			// The manager keeps an instance per id, so each type has its own.
			id: implementation,
			name: 'client',
			host: 'localhost',
			port: 6800,
			...values,
			implementation
		})
		.run();
}

const grab = () =>
	musicGrabService.grabAlbum('album-1', {
		candidate: {
			title: 'Example Artist - Example Album FLAC',
			protocol: 'torrent',
			magnetUrl: `magnet:?xt=urn:btih:${HASH}`,
			infoHash: HASH,
			categories: [3040]
		} as never
	});

/** The options aria2 was given with the release. */
const addOptions = () => added[0]?.[1];

describe('album grab through aria2', () => {
	it.each([
		{ stored: 'movie and tv categories only', categoryMap: { movie: 'movies', tv: 'tv' } },
		{ stored: 'no category map', categoryMap: null }
	])('saves into the download root with $stored', async ({ categoryMap }) => {
		addClient({ categoryMap, downloadPathRemote: '/downloads/' });

		await grab();

		expect(added).toHaveLength(1);
		expect(addOptions()).toEqual({ dir: '/downloads' });
	});

	it.each([
		{ remote: '/', dir: '/' },
		{ remote: 'D:/', dir: 'D:/' },
		{ remote: 'D:\\', dir: 'D:\\' },
		{ remote: 'D:', dir: 'D:' },
		{ remote: '/downloads', dir: '/downloads' },
		{ remote: 'D:/Downloads/', dir: 'D:/Downloads' },
		{ remote: 'D:\\Downloads', dir: 'D:\\Downloads' },
		{ remote: '//server/share', dir: '//server/share' },
		{ remote: '\\\\server\\share\\', dir: '\\\\server\\share\\' }
	])('saves into $dir for a client path of $remote', async ({ remote, dir }) => {
		addClient({ categoryMap: null, downloadPathRemote: remote });

		await grab();

		expect(addOptions()).toEqual({ dir });
	});

	it("leaves the folder to aria2 when the client's path is not set", async () => {
		addClient({ categoryMap: null });

		await grab();

		expect(added).toHaveLength(1);
		expect(addOptions()).toEqual({});
	});

	it('still uses a stored music category as the sub folder', async () => {
		addClient({ categoryMap: { music: 'music' }, downloadPathRemote: '/downloads' });

		await grab();

		expect(addOptions()).toEqual({ dir: '/downloads/music' });
	});
});

describe('the form of an aria2 client', () => {
	it('sends the music category as the dialog holds it, also an empty one', () => {
		// Why a stored client can have none: DownloadClientModal starts a new client
		// with 'music' and shows a stored one as it is, and aria2 has no field to
		// change either value. This holds without the fix as well.
		const created = serializeDownloadClientForm(form('music'), false, 'add');
		const edited = serializeDownloadClientForm(form(''), false, 'edit');

		expect(created).toMatchObject({ musicCategory: 'music' });
		expect(edited).toMatchObject({ musicCategory: '' });
	});
});

describe('album grab through a client with categories', () => {
	it('still needs a music category', async () => {
		addClient({ implementation: 'qbittorrent', port: 8080, categoryMap: null });

		await expect(grab()).rejects.toThrow(
			'Download client "client" has no music category configured'
		);
		expect(added).toHaveLength(0);
	});
});
