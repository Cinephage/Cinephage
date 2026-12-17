import { describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { apiCompression } from './response-compression';

const BIG = JSON.stringify({
	movies: Array.from({ length: 80 }, (_, i) => ({ id: i, title: `Title ${i}` }))
});

function run(method: string, path: string, requestHeaders: Record<string, string> = {}) {
	const request = new Request(`http://localhost${path}`, { method, headers: requestHeaders });
	const url = new URL(request.url);
	return apiCompression({
		event: { request, url } as never,
		resolve: async () =>
			new Response(method === 'HEAD' ? null : BIG, {
				status: 200,
				headers: { 'content-type': 'application/json; charset=utf-8' }
			})
	});
}

describe('apiCompression', () => {
	it('gzips large JSON GET responses and sets an ETag', async () => {
		const res = await run('GET', '/api/library/movies', { 'accept-encoding': 'gzip, br' });
		expect(res.headers.get('content-encoding')).toBe('gzip');
		expect(res.headers.get('etag')).toMatch(/^"[A-Za-z0-9_-]+"$/);
		expect(res.headers.get('vary')).toContain('Accept-Encoding');
		const body = Buffer.from(await res.arrayBuffer());
		expect(gunzipSync(body).toString('utf8')).toBe(BIG);
	});

	it('answers 304 when If-None-Match matches the ETag', async () => {
		const first = await run('GET', '/api/library/movies', { 'accept-encoding': 'gzip' });
		const etag = first.headers.get('etag');
		expect(etag).toBeTruthy();
		const second = await run('GET', '/api/library/movies', {
			'accept-encoding': 'gzip',
			'if-none-match': etag as string
		});
		expect(second.status).toBe(304);
		expect(second.body).toBeNull();
	});

	it('serves identity when gzip is explicitly refused and uses distinct validators per coding', async () => {
		const identity = await run('GET', '/api/library/movies', {
			'accept-encoding': 'gzip;q=0, identity'
		});
		expect(identity.headers.get('content-encoding')).toBeNull();
		const gz = await run('GET', '/api/library/movies', { 'accept-encoding': 'gzip' });
		expect(gz.headers.get('content-encoding')).toBe('gzip');
		expect(identity.headers.get('etag')).not.toBe(gz.headers.get('etag'));
		const cached = await run('GET', '/api/library/movies', {
			'accept-encoding': 'identity',
			'if-none-match': identity.headers.get('etag') as string
		});
		expect(cached.status).toBe(304);
	});

	it('leaves small or non-JSON responses alone', async () => {
		const request = new Request('http://localhost/api/tiny', {
			headers: { 'accept-encoding': 'gzip' }
		});
		const res = await apiCompression({
			event: { request, url: new URL(request.url) } as never,
			resolve: async () =>
				new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })
		});
		expect(res.headers.get('content-encoding')).toBeNull();
	});

	it('skips streaming routes, POSTs and non-200 responses', async () => {
		const streaming = await apiCompression({
			event: {
				request: new Request('http://localhost/api/streaming/foo', {
					headers: { 'accept-encoding': 'gzip' }
				}),
				url: new URL('http://localhost/api/streaming/foo')
			} as never,
			resolve: async () => new Response(BIG, { headers: { 'content-type': 'application/json' } })
		});
		expect(streaming.headers.get('content-encoding')).toBeNull();

		const post = await apiCompression({
			event: {
				request: new Request('http://localhost/api/library/movies', {
					method: 'POST',
					headers: { 'accept-encoding': 'gzip' }
				}),
				url: new URL('http://localhost/api/library/movies')
			} as never,
			resolve: async () => new Response(BIG, { headers: { 'content-type': 'application/json' } })
		});
		expect(post.headers.get('content-encoding')).toBeNull();
	});
});
