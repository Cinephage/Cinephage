/**
 * gzip + ETag for JSON API responses.
 *
 * SvelteKit does not compress API routes. The library lists are large (about
 * 1 MB of JSON for ~1200 titles) and stable between writes, so GET/HEAD JSON
 * responses get a strong ETag (a matching If-None-Match answers 304 with no
 * body) and gzip when the client accepts it. Streaming routes and auth routes
 * are left untouched. Compression runs off the event loop (async zlib) and
 * each content coding gets its own validator, as HTTP requires.
 */

import type { Handle } from '@sveltejs/kit/hooks';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip as gzipCallback } from 'node:zlib';
import { stripBase } from '#lib/paths.js';

const gzip = promisify(gzipCallback) as (input: Buffer) => Promise<Buffer>;
const MIN_BYTES = 1024;
const SKIP_PREFIXES = ['/api/streaming/', '/api/auth/', '/api/health'];

/** True when Accept-Encoding explicitly allows gzip (and does not say gzip;q=0). */
function acceptsGzip(header: string | null): boolean {
	if (!header) return false;
	for (const part of header.split(',')) {
		const [token, ...params] = part.trim().split(';');
		const coding = (token ?? '').trim().toLowerCase();
		if (coding !== 'gzip' && coding !== 'x-gzip') continue;
		let quality = 1;
		for (const param of params) {
			const [key, value] = param.trim().split('=');
			if (key?.trim().toLowerCase() === 'q') {
				const parsed = Number.parseFloat(value ?? '1');
				quality = Number.isNaN(parsed) ? 0 : parsed;
			}
		}
		return quality > 0;
	}
	return false;
}

export const apiCompression: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	const { request, url } = event;
	const method = request.method;
	if (method !== 'GET' && method !== 'HEAD') return response;
	const path = stripBase(url.pathname);
	if (!path.startsWith('/api/')) return response;
	if (SKIP_PREFIXES.some((prefix) => path.startsWith(prefix))) return response;
	if (response.status !== 200) return response;
	const type = response.headers.get('content-type') ?? '';
	if (!type.startsWith('application/json')) return response;
	if (response.headers.has('content-encoding')) return response;

	const raw = new Uint8Array(await response.arrayBuffer());
	const baseTag = createHash('sha256').update(raw).digest('base64url').slice(0, 22);
	const compress =
		acceptsGzip(request.headers.get('accept-encoding')) && raw.byteLength >= MIN_BYTES;
	// A strong ETag identifies one representation: the gzip body and the
	// identity body must not share a validator.
	const etag = compress ? `"${baseTag}-gz"` : `"${baseTag}"`;
	const headers = new Headers(response.headers);
	headers.set('etag', etag);
	if (!headers.has('cache-control')) headers.set('cache-control', 'private, no-cache');
	headers.append('vary', 'Accept-Encoding');

	const inm = request.headers.get('if-none-match');
	if (inm && inm.split(',').some((value) => value.trim() === etag)) {
		headers.delete('content-length');
		return new Response(null, { status: 304, headers });
	}

	if (!compress) {
		headers.set('content-length', String(raw.byteLength));
		return new Response(method === 'HEAD' ? null : raw, { status: 200, headers });
	}
	const body = new Uint8Array(await gzip(Buffer.from(raw)));
	headers.set('content-encoding', 'gzip');
	headers.set('content-length', String(body.byteLength));
	return new Response(method === 'HEAD' ? null : body, { status: 200, headers });
};
