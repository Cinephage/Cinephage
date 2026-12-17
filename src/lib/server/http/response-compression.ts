/**
 * gzip + ETag for JSON API responses.
 *
 * SvelteKit does not compress API routes. The library lists are large (about
 * 1 MB of JSON for ~1200 titles) and stable between writes, so GET/HEAD JSON
 * responses get a strong ETag (a matching If-None-Match answers 304 with no
 * body) and gzip when the client accepts it. Streaming routes and auth routes
 * are left untouched.
 */

import type { Handle } from '@sveltejs/kit/hooks';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const MIN_BYTES = 1024;
const SKIP_PREFIXES = ['/api/streaming/', '/api/auth/', '/api/health'];

export const apiCompression: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	const { request, url } = event;
	const method = request.method;
	if (method !== 'GET' && method !== 'HEAD') return response;
	if (!url.pathname.startsWith('/api/')) return response;
	if (SKIP_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return response;
	if (response.status !== 200) return response;
	const type = response.headers.get('content-type') ?? '';
	if (!type.startsWith('application/json')) return response;
	if (response.headers.has('content-encoding')) return response;

	const raw = Buffer.from(await response.arrayBuffer());
	const etag = `"${createHash('sha256').update(raw).digest('base64url').slice(0, 22)}"`;
	const headers = new Headers(response.headers);
	headers.set('etag', etag);
	if (!headers.has('cache-control')) headers.set('cache-control', 'private, no-cache');
	headers.append('vary', 'Accept-Encoding');

	const inm = request.headers.get('if-none-match');
	if (inm && inm.split(',').some((value) => value.trim() === etag)) {
		headers.delete('content-length');
		return new Response(null, { status: 304, headers });
	}

	const acceptsGzip = /\bgzip\b/.test(request.headers.get('accept-encoding') ?? '');
	if (method === 'HEAD' || !acceptsGzip || raw.byteLength < MIN_BYTES) {
		headers.set('content-length', String(raw.byteLength));
		return new Response(method === 'HEAD' ? null : raw, { status: 200, headers });
	}
	const gz = gzipSync(raw);
	headers.set('content-encoding', 'gzip');
	headers.set('content-length', String(gz.byteLength));
	return new Response(gz, { status: 200, headers });
};
