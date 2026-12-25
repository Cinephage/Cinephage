import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const { TraktClient } = await import('./TraktClient.js');

const client = new TraktClient({ clientId: 'id', clientSecret: 'secret' });

afterEach(() => vi.unstubAllGlobals());

function answer(...responses: Response[]) {
	const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
	for (const response of responses) fetchMock.mockResolvedValueOnce(response);
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

const movie = (trakt: number) => ({
	type: 'movie',
	movie: { title: `Movie ${trakt}`, year: 2020, ids: { trakt, tmdb: trakt * 10 } }
});

describe('TraktClient device link', () => {
	it.each([
		[400, null, 'pending'],
		[400, { error: 'authorization_pending' }, 'pending'],
		[400, { error: 'expired_token' }, 'refused'],
		[404, null, 'refused'],
		[409, null, 'refused'],
		[410, null, 'refused'],
		[418, null, 'refused'],
		[429, null, 'pending']
	])('reads %i %j as %s', async (status, body, expected) => {
		answer(new Response(body && JSON.stringify(body), { status }));
		expect((await client.pollDeviceToken('code')).status).toBe(expected);
	});

	it('reports a refused application instead of waiting for an approval', async () => {
		answer(new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 }));
		await expect(client.pollDeviceToken('code')).rejects.toThrow('invalid_client');
	});
});

describe('TraktClient tokens', () => {
	it('returns null for a refresh token that is spent', async () => {
		answer(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
		expect(await client.refresh('old')).toBeNull();
	});

	it('throws while Trakt is down, so that the link is kept', async () => {
		answer(new Response('', { status: 503 }));
		await expect(client.refresh('old')).rejects.toThrow('503');
	});
});

describe('TraktClient lists', () => {
	it('reads every page and leaves out what is neither a movie nor a show', async () => {
		const paged = { headers: { 'x-pagination-page-count': '2' } };
		const fetchMock = answer(
			Response.json([movie(1), { type: 'person', person: {} }], paged),
			Response.json([movie(2)], paged)
		);
		const items = await client.getItems('/lists/5/items');
		expect(items.map(({ title }) => title.ids.tmdb)).toEqual([10, 20]);
		expect(fetchMock.mock.calls.map(([url]) => new URL(url).searchParams.get('page'))).toEqual([
			'1',
			'2'
		]);
	});

	it('asks once when the answer is not paged', async () => {
		const fetchMock = answer(Response.json([movie(1)]));
		expect(await client.getItems('/lists/5/items')).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});
