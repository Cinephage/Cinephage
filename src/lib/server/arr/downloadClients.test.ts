import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { downloadClients, settings } from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const testClientWithCredentialFallback = vi.fn();
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({ testClientWithCredentialFallback }),
	usesPasswordAsApiKey: (implementation: string) => implementation === 'sabnzbd'
}));

const { buildDownloadClientByArrId, buildDownloadClients, testDownloadClientFromArr } =
	await import('./downloadClients.js');

type Field = { name: string; value: unknown };
const valuesOf = (client: Record<string, unknown> | undefined) =>
	Object.fromEntries((client?.fields as Field[]).map(({ name, value }) => [name, value]));

let id: number;

beforeEach(async () => {
	testClientWithCredentialFallback.mockReset().mockResolvedValue({ success: true });
	testDb.db.delete(settings).run();
	testDb.db.delete(downloadClients).run();
	testDb.db
		.insert(downloadClients)
		.values({
			id: 'sab',
			name: 'SAB',
			implementation: 'sabnzbd',
			host: '10.0.0.2',
			port: 8085,
			password: 'stored-secret',
			movieCategory: 'films',
			tvCategory: 'shows'
		})
		.run();
	const [client] = await buildDownloadClients('Sonarr');
	id = client.id as number;
});

describe('downloadclient', () => {
	it('names the address and the category of the app that asks', async () => {
		const [sonarr] = await buildDownloadClients('Sonarr');
		expect(valuesOf(sonarr)).toEqual({
			host: '10.0.0.2',
			port: 8085,
			useSsl: false,
			urlBase: '',
			apiKey: '********',
			tvCategory: 'shows'
		});

		const radarr = valuesOf(await buildDownloadClientByArrId(id, 'Radarr'));
		expect(radarr.movieCategory).toBe('films');
		expect(radarr).not.toHaveProperty('tvCategory');
	});

	it('never sends the stored secret', async () => {
		expect(JSON.stringify(await buildDownloadClients('Radarr'))).not.toContain('stored-secret');
	});

	it('knows no client by another id', async () => {
		expect(await buildDownloadClientByArrId(id + 1000, 'Sonarr')).toBeUndefined();
	});
});

describe('downloadclient/test', () => {
	/** The client as a caller sends it back, with some settings changed. */
	const sendBack = async (changes: Record<string, unknown>) => {
		const client = await buildDownloadClientByArrId(id, 'Sonarr');
		const fields = (client?.fields as Field[]).map((field) =>
			field.name in changes ? { ...field, value: changes[field.name] } : field
		);
		return testDownloadClientFromArr({ ...client, fields });
	};

	it('tests with the URL base sent, and leaves the health of the client alone', async () => {
		expect(await sendBack({ urlBase: '/probe-1' })).toEqual({ status: 200, body: {} });
		expect(testClientWithCredentialFallback).toHaveBeenCalledWith(
			'sab',
			{ urlBase: '/probe-1' },
			{ recordHealth: false }
		);
	});

	it('reports a failed test as a validation error', async () => {
		testClientWithCredentialFallback.mockResolvedValue({ success: false, error: 'No answer' });
		const result = await sendBack({});
		expect(result.status).toBe(400);
		expect(result.body).toEqual([expect.objectContaining({ errorMessage: 'No answer' })]);
	});

	it.each([{ host: 'evil.example' }, { port: 1 }, { useSsl: true }])(
		'does not send the stored secret elsewhere: %o',
		async (changes) => {
			expect((await sendBack(changes)).status).toBe(400);
			expect(testClientWithCredentialFallback).not.toHaveBeenCalled();
		}
	);

	it('refuses a body without a stored client', async () => {
		expect((await testDownloadClientFromArr(null)).status).toBe(400);
		expect((await testDownloadClientFromArr({ id: id + 1000, fields: [] })).status).toBe(404);
	});
});
