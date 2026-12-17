/**
 * Notifly transport contract: the trigger endpoint, the key header, the
 * workflow payload, and how an unacknowledged or rejected trigger is reported.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { notiflyAgent } from './notifly.js';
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

const config = { apiKey: 'nfly_abc', workflow: 'cinephage-events', subscriberId: 'john-test' };
const processed = () =>
	new Response(JSON.stringify({ data: { acknowledged: true, status: 'processed' } }), {
		status: 201
	});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('notifly agent', () => {
	it('triggers the workflow with the key header and the message as payload', async () => {
		const fetchMock = vi.fn().mockResolvedValue(processed());
		vi.stubGlobal('fetch', fetchMock);

		const result = await notiflyAgent.send(config, message, { event: 'import' });

		expect(result).toEqual({ ok: true, status: 201 });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://api.notifly.io/v1/events/trigger');
		expect(init.method).toBe('POST');
		expect(init.headers.authorization).toBe('ApiKey nfly_abc');
		expect(url).not.toContain('nfly_abc');

		expect(JSON.parse(init.body)).toEqual({
			name: 'cinephage-events',
			to: { subscriberId: 'john-test' },
			payload: {
				event: 'import',
				title: 'Imported: Arrival (2016)',
				body: 'Movie imported into the library',
				url: 'https://cinephage.example.com/movie/1',
				imageUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
				fields: [{ name: 'Quality', value: '1080p WEB-DL' }]
			}
		});
	});

	it('reports a trigger that Notifly accepted but did not run', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ data: { acknowledged: true, status: 'error' } }), {
					status: 201
				})
			)
		);

		const result = await notiflyAgent.send(config, message, { event: 'import' });

		expect(result.ok).toBe(false);
		expect(result.error).toContain('cinephage-events');
	});

	it('reports a non-2xx answer as a failed delivery with the status', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(new Response('{"message":"Unauthorized"}', { status: 401 }))
		);

		const result = await notiflyAgent.send(config, message, { event: 'import' });

		expect(result.ok).toBe(false);
		expect(result.status).toBe(401);
		expect(result.error).toContain('401');
	});

	it('fails fast when a field is missing', async () => {
		const result = await notiflyAgent.send({ apiKey: 'k' }, message, { event: 'import' });
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/workflow ID/);
	});

	it('sends the canned test message from test()', async () => {
		const fetchMock = vi.fn().mockResolvedValue(processed());
		vi.stubGlobal('fetch', fetchMock);

		await notiflyAgent.test(config, {
			...message,
			event: 'test',
			title: 'Cinephage test notification'
		});

		expect(JSON.parse(fetchMock.mock.calls[0][1].body).payload.title).toBe(
			'Cinephage test notification'
		);
	});

	it('stores the API key as a secret', () => {
		const key = notiflyAgent.fields.find((field) => field.key === 'apiKey');
		expect(key?.secret).toBe(true);
	});
});
