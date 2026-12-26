import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequest, createRequestEvent } from '../../../../test/api-helper.js';

const cwMock = vi.hoisted(() => ({ listContinueWatching: vi.fn() }));
vi.mock('#lib/server/playback/continue-watching.js', () => cwMock);

vi.mock('#lib/server/db/index.js', async () => {
	const { createTestDb } = await import('../../../../test/db-helper.js');
	return createTestDb();
});

const { GET } = await import('./+server');

const URL_BASE = 'http://localhost/api/playback/continue-watching';

async function call(url: string, auth: 'admin' | 'user' | false = 'user'): Promise<Response> {
	const request = createRequest('GET', undefined, { url });
	return await GET(createRequestEvent(request, {}, { auth }) as never);
}

beforeEach(() => {
	cwMock.listContinueWatching.mockReset();
});

describe('GET /api/playback/continue-watching', () => {
	it('requires a signed-in user', async () => {
		expect((await call(URL_BASE, false)).status).toBe(401);
	});

	it('returns the signed-in user\u2019s items and clamps limit', async () => {
		cwMock.listContinueWatching.mockResolvedValueOnce([
			{ kind: 'movie', fileId: 'mf-1', title: 'Movie' }
		]);
		const res = await call(`${URL_BASE}?limit=999`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			items: [{ kind: 'movie', fileId: 'mf-1', title: 'Movie' }]
		});
		expect(cwMock.listContinueWatching).toHaveBeenCalledWith('test-user-user', 50, new Set());
	});

	it('defaults the limit and reports store failures as 500', async () => {
		cwMock.listContinueWatching.mockRejectedValueOnce(new Error('db down'));
		const res = await call(URL_BASE);
		expect(res.status).toBe(500);
		expect((await res.json()).code).toBe('CONTINUE_WATCHING_FAILED');
		expect(cwMock.listContinueWatching).toHaveBeenCalledWith('test-user-user', 20, new Set());
	});
});
