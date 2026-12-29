import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithTimeout, resolveAndValidateUrl, warn, error } = vi.hoisted(() => ({
	fetchWithTimeout: vi.fn(),
	resolveAndValidateUrl: vi.fn(),
	warn: vi.fn(),
	error: vi.fn()
}));

vi.mock('#lib/logging/index.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/logging/index.js')>();
	return { ...actual, logger: { debug: vi.fn(), info: vi.fn(), warn, error } };
});

vi.mock('#lib/server/http/ssrf-protection.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/http/ssrf-protection.js')>();
	return { ...actual, fetchWithTimeout, resolveAndValidateUrl };
});

vi.mock('#lib/server/streaming/index.js', () => ({
	getBaseUrlAsync: async () => 'http://cinephage.test'
}));

import { UnsafeUrlError } from '#lib/server/http/ssrf-protection.js';
import { GET as proxy } from './proxy/+server';
import { GET as subtitle } from './subtitle/+server';

const INTERNAL = "Hostname 'media.test' resolves to private IP: 10.1.2.3";

async function call(handler: typeof proxy | typeof subtitle) {
	const url = new URL('http://cinephage.test/api/streaming?url=https%3A%2F%2Fmedia.test%2Ffile');
	const event = { url, request: new Request(url) };
	const response = await (handler as (event: unknown) => Promise<Response>)(event);
	return { status: response.status, body: await response.json() };
}

describe.each([
	{ name: 'stream proxy', handler: proxy, failure: 'Proxy error' },
	{ name: 'subtitle proxy', handler: subtitle, failure: 'Subtitle proxy error' }
])('$name errors', ({ handler, failure }) => {
	beforeEach(() => {
		vi.resetAllMocks();
		resolveAndValidateUrl.mockResolvedValue({ safe: true });
	});

	it('logs an unexpected failure without sending its message', async () => {
		// Aborts are not retried by the stream proxy, so the test does not wait.
		const cause = new DOMException(INTERNAL, 'AbortError');
		fetchWithTimeout.mockRejectedValue(cause);

		expect(await call(handler)).toEqual({ status: 500, body: { error: failure } });
		expect(error).toHaveBeenCalledOnce();
	});

	it('does not send why a URL is refused', async () => {
		resolveAndValidateUrl.mockResolvedValue({ safe: false, reason: INTERNAL });

		expect(await call(handler)).toEqual({ status: 403, body: { error: 'URL not allowed' } });
		expect(warn.mock.calls[0]![0]).toMatchObject({ reason: INTERNAL });
	});

	it('does not send why a redirect is refused', async () => {
		resolveAndValidateUrl
			.mockResolvedValueOnce({ safe: true })
			.mockResolvedValueOnce({ safe: false, reason: INTERNAL });
		fetchWithTimeout.mockResolvedValue(
			new Response(null, { status: 302, headers: { location: 'https://other.test/' } })
		);

		expect(await call(handler)).toEqual({
			status: 403,
			body: { error: 'Redirect target not allowed' }
		});
		expect(warn.mock.calls[0]![0]).toMatchObject({ reason: INTERNAL });
	});

	it('does not send why the fetch itself refused a URL', async () => {
		fetchWithTimeout.mockRejectedValue(new UnsafeUrlError(INTERNAL));

		const { status, body } = await call(handler);
		expect([403, 500]).toContain(status);
		expect(JSON.stringify(body)).not.toContain('10.1.2.3');
	});
});
