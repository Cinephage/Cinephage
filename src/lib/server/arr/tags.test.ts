import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import { arrIdMappings, settings } from '#lib/server/db/schema.js';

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

const { setArrCompatEnabled } = await import('./arrCompatSettings.js');
const { getOrAssignArrId } = await import('./ArrIdMappingService.js');
const routes = {
	radarr: await import('../../../routes/api/radarr/api/v3/tag/+server.js'),
	sonarr: await import('../../../routes/api/sonarr/api/v3/tag/+server.js')
};

type App = keyof typeof routes;

function event(role: string, body?: unknown) {
	return {
		locals: { user: { id: 'u', role }, session: { id: 's' } },
		request: new Request('http://localhost/tag', {
			method: body === undefined ? 'GET' : 'POST',
			body: body === undefined ? undefined : JSON.stringify(body)
		})
	} as never;
}

const list = async (app: App) => (await routes[app].GET(event('admin'))).json();
const create = (app: App, body: unknown, role = 'admin') => routes[app].POST(event(role, body));

beforeEach(async () => {
	testDb.db.delete(arrIdMappings).run();
	testDb.db.delete(settings).run();
	await setArrCompatEnabled(true);
});

describe.each(['radarr', 'sonarr'] as const)('tags on the %s API', (app) => {
	it('starts empty', async () => {
		expect(await list(app)).toEqual([]);
	});

	it('creates a tag and lists it', async () => {
		const response = await create(app, { label: '2-viewer' });
		expect(response.status).toBe(201);
		const tag = await response.json();
		expect(tag).toEqual({ id: expect.any(Number), label: '2-viewer' });
		expect(await list(app)).toEqual([tag]);
	});

	it('gives the existing tag back for the same label, whatever its case', async () => {
		const first = await (await create(app, { label: '2-Viewer' })).json();
		const again = await (await create(app, { label: ' 2-viewer ' })).json();
		expect(again).toEqual(first);
		expect(await list(app)).toHaveLength(1);
	});

	it('gives one tag to two requests at the same time', async () => {
		const answers = await Promise.all([1, 2, 3].map(() => create(app, { label: '3-other' })));
		const ids = await Promise.all(answers.map(async (r) => (await r.json()).id));
		expect(new Set(ids).size).toBe(1);
	});

	it.each([{}, { label: '  ' }, { label: 5 }])('refuses %j', async (body) => {
		await expect(create(app, body)).rejects.toThrow('Validation failed');
		expect(await list(app)).toEqual([]);
	});

	it('is closed to users who are not admins', async () => {
		expect((await create(app, { label: 'x' }, 'user')).status).toBe(403);
		expect(await list(app)).toEqual([]);
	});

	it('answers 404 while the compatibility layer is off', async () => {
		await setArrCompatEnabled(false);
		expect((await create(app, { label: 'x' })).status).toBe(404);
	});
});

it('lists only tags, not the other entities that have an ID', async () => {
	await getOrAssignArrId('movie', 'some-movie');
	expect(await list('radarr')).toEqual([]);
});
