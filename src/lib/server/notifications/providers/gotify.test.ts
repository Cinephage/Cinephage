/**
 * Gotify transport contract: the message endpoint, the token header, the
 * priority clamp, and how a non-2xx answer is reported.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { gotifyAgent } from './gotify.js';
import type { RenderedNotification } from '../core/agent.js';

const message: RenderedNotification = {
	event: 'import',
	title: 'Imported: Arrival (2016)',
	body: 'Movie imported into the library',
	color: 0x57f287,
	url: 'https://cinephage.example.com/movie/1',
	imageUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
	fields: [{ name: 'Quality', value: '1080p WEB-DL' }],
	timestamp: '2026-01-01T00:00:00.000Z'
};

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('gotify agent', () => {
	it('posts to /message with the app token header and click extras', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const result = await gotifyAgent.send(
			{ serverUrl: 'https://gotify.example.com/', token: 'AbCdEf', priority: '8' },
			message,
			{ event: 'import' }
		);

		expect(result).toEqual({ ok: true, status: 200 });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://gotify.example.com/message');
		expect(init.method).toBe('POST');
		expect(init.headers['x-gotify-key']).toBe('AbCdEf');
		expect(url).not.toContain('AbCdEf');

		const body = JSON.parse(init.body);
		expect(body).toMatchObject({
			title: 'Imported: Arrival (2016)',
			message: 'Movie imported into the library',
			priority: 8,
			extras: {
				'client::notification': {
					click: { url: 'https://cinephage.example.com/movie/1' },
					bigImageUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg'
				}
			}
		});
	});

	it('defaults the priority to 5 and clamps it to 0-10', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
		const base = { serverUrl: 'https://gotify.example.com', token: 't' };

		await gotifyAgent.send(base, message, { event: 'import' });
		await gotifyAgent.send({ ...base, priority: '99' }, message, { event: 'import' });

		expect(JSON.parse(fetchMock.mock.calls[0][1].body).priority).toBe(5);
		expect(JSON.parse(fetchMock.mock.calls[1][1].body).priority).toBe(10);
	});

	it('reports a non-2xx answer as a failed delivery with the status', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(new Response('{"error":"Unauthorized"}', { status: 401 }))
		);

		const result = await gotifyAgent.send(
			{ serverUrl: 'https://gotify.example.com', token: 'bad' },
			message,
			{ event: 'import' }
		);

		expect(result.ok).toBe(false);
		expect(result.status).toBe(401);
		expect(result.error).toContain('401');
	});

	it('fails fast when the server URL or token is missing', async () => {
		const result = await gotifyAgent.send({ token: 't' }, message, { event: 'import' });
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/server URL/);
	});

	it('sends the canned test message from test()', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		await gotifyAgent.test(
			{ serverUrl: 'https://gotify.example.com', token: 't' },
			{ ...message, event: 'test', title: 'Cinephage test notification' }
		);

		const body = JSON.parse(fetchMock.mock.calls[0][1].body);
		expect(body.title).toBe('Cinephage test notification');
	});

	it('stores the app token as a secret', () => {
		const token = gotifyAgent.fields.find((field) => field.key === 'token');
		expect(token?.secret).toBe(true);
	});
});
