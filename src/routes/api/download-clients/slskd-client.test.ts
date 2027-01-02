/**
 * The download client dialog offers slskd, so the create, update and test
 * routes must work for it. Real route handlers and manager on a test
 * database; only the HTTP calls to the client are mocked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestDb, createTestDb, destroyTestDb } from '../../../test/db-helper';
import { callHandler } from '../../../test/api-helper';
import { downloadClients } from '#lib/server/db/schema.js';
import {
	downloadClientCreateSchema,
	downloadClientImplementationSchema
} from '#lib/validation/schemas.js';
import {
	serializeDownloadClientForm,
	type DownloadClientFormState
} from '#lib/components/downloadClients/formSerializer.js';
import type { DownloadClientFormData } from '#lib/types/downloadClient.js';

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

const { POST } = await import('./+server');
const { PUT } = await import('./[id]/+server');
const { POST: testBeforeSave } = await import('./test/+server');
const { POST: testSaved } = await import('./[id]/test/+server');

/** What the dialog holds for a new slskd client. */
const slskdForm: DownloadClientFormState = {
	name: 'slskd',
	enabled: true,
	host: 'localhost',
	port: 5030,
	useSsl: false,
	urlBase: '',
	urlBaseEnabled: false,
	mountMode: '',
	username: '',
	password: 'slskd-key',
	movieCategory: 'movies',
	tvCategory: 'tv',
	musicCategory: 'music',
	recentPriority: 'normal',
	olderPriority: 'normal',
	initialState: 'start',
	sequentialDownload: false,
	seedRatioLimit: '',
	seedTimeLimit: null,
	downloadPathLocal: '/data/slskd',
	downloadPathRemote: '/downloads',
	tempPathLocal: '',
	tempPathRemote: '',
	maxConnections: 10,
	priority: 1,
	implementation: 'slskd',
	removeAfterImport: true,
	allowMovies: true,
	allowTv: true,
	allowMusic: true
};

function body(form: Partial<DownloadClientFormState>, mode: 'add' | 'edit') {
	return serializeDownloadClientForm(
		{ ...slskdForm, ...form },
		false,
		mode
	) as DownloadClientFormData;
}

/** The request the settings page sends for "Test connection". */
function testBody(data: DownloadClientFormData, id?: string) {
	return {
		id,
		implementation: data.implementation,
		host: data.host,
		port: data.port,
		useSsl: data.useSsl,
		urlBase: data.urlBase,
		mountMode: data.mountMode,
		username: data.username || null,
		password: data.password || null,
		apiToken: data.apiToken || null
	};
}

const create = (data: unknown) => callHandler(POST, 'POST', data, { auth: 'admin' });
const update = (id: string, data: unknown) =>
	callHandler(PUT, 'PUT', data, { auth: 'admin', params: { id } });

/** A slskd that answers only when the request carries `key`. */
function fakeSlskd(key: string) {
	const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
		const sent = new Headers(init?.headers).get('X-API-Key');
		if (sent !== key) return new Response('', { status: 401 });
		return Response.json({
			version: { current: '0.0.0' },
			server: { isLoggedIn: true }
		});
	});
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

/** Whether the saved client logs in to a slskd that wants `key`. */
async function savedClientUses(id: string, key: string) {
	fakeSlskd(key);
	const response = await callHandler(testSaved, 'POST', undefined, { params: { id } });
	return response.data;
}

async function createSlskd(): Promise<string> {
	const response = await create(body({}, 'add'));
	expect(response.status).toBe(200);
	return (response.data as { client: { id: string } }).client.id;
}

beforeEach(() => clearTestDb(testDb));
afterEach(() => vi.unstubAllGlobals());
afterAll(() => destroyTestDb(testDb));

describe('slskd in the download client API', () => {
	it('creates the client the dialog sends', async () => {
		const id = await createSlskd();

		const [row] = testDb.db.select().from(downloadClients).all();
		expect(row).toMatchObject({
			id,
			implementation: 'slskd',
			host: 'localhost',
			port: 5030,
			downloadPathLocal: '/data/slskd',
			downloadPathRemote: '/downloads'
		});
		// The API key is kept in the password column, encrypted.
		expect(row.password).not.toBe('slskd-key');
		expect(await savedClientUses(id, 'slskd-key')).toMatchObject({ success: true });
	});

	it('updates a stored client and keeps the API key left blank', async () => {
		const id = await createSlskd();

		const response = await update(id, body({ port: 5031, password: '' }, 'edit'));

		expect(response.status).toBe(200);
		expect(testDb.db.select().from(downloadClients).all()).toMatchObject([{ port: 5031 }]);
		expect(await savedClientUses(id, 'slskd-key')).toMatchObject({ success: true });
	});

	it('tests a new client with the typed API key', async () => {
		const fetchMock = fakeSlskd('slskd-key');

		const response = await callHandler(testBeforeSave, 'POST', testBody(body({}, 'add')));

		expect(response.data).toMatchObject({ success: true });
		expect(String(fetchMock.mock.calls[0][0])).toBe('http://localhost:5030/api/v0/application');
	});

	it('tests a changed API key while editing', async () => {
		await createSlskd();
		fakeSlskd('new-key');

		const data = body({ password: 'new-key' }, 'edit');
		// The page sends no id when a new key was typed.
		const response = await callHandler(testBeforeSave, 'POST', testBody(data));

		expect(response.data).toMatchObject({ success: true });
	});

	it('tests an edited client with the stored API key', async () => {
		const id = await createSlskd();
		fakeSlskd('slskd-key');

		const data = body({ password: '' }, 'edit');
		const response = await callHandler(testBeforeSave, 'POST', testBody(data, id));
		const saved = await callHandler(testSaved, 'POST', undefined, { params: { id } });

		expect(response.data).toMatchObject({ success: true });
		expect(saved.data).toMatchObject({ success: true });
	});

	it('reports a wrong API key', async () => {
		fakeSlskd('another-key');

		const response = await callHandler(testBeforeSave, 'POST', testBody(body({}, 'add')));

		expect(response.data).toMatchObject({ success: false });
	});
});

describe('other download clients', () => {
	it('tests a new SABnzbd client with the typed API key', async () => {
		const fetchMock = vi.fn(async () => new Response('', { status: 401 }));
		vi.stubGlobal('fetch', fetchMock);

		const data = body({ implementation: 'sabnzbd', port: 8080, password: 'sab-key' }, 'add');
		await callHandler(testBeforeSave, 'POST', testBody(data));

		const calls = fetchMock.mock.calls as unknown as [string | URL][];
		expect(String(calls[0]?.[0])).toContain('apikey=sab-key');
	});

	it.each(['sabnzbd', 'qbittorrent', 'torbox'] as const)(
		'still creates and updates %s',
		async (implementation) => {
			const form = { name: 'client', implementation, apiToken: 'token' };
			const created = await create(body(form, 'add'));
			expect(created.status).toBe(200);
			const { id } = (created.data as { client: { id: string } }).client;

			const updated = await update(id, body({ ...form, priority: 2 }, 'edit'));

			expect(updated.status).toBe(200);
			expect(testDb.db.select().from(downloadClients).all()).toMatchObject([
				{ implementation, priority: 2 }
			]);
		}
	);

	it('accepts every implementation of the type list', () => {
		const rejected = downloadClientImplementationSchema.options.filter((implementation) => {
			const debrid = body({ implementation, apiToken: 'token' }, 'add');
			return !downloadClientCreateSchema.safeParse(debrid).success;
		});

		expect(rejected).toEqual([]);
	});
});
