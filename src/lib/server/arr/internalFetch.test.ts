import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/paths.js', async (importOriginal) => {
	const paths = await importOriginal<typeof import('#lib/paths.js')>();
	return { ...paths, withBase: (path: string) => paths.joinBasePath('/cinephage', path) };
});

const { withForwardedApiKey } = await import('./internalFetch.js');

function eventWith(headers: Record<string, string>) {
	const url = new URL('http://localhost/cinephage/api/radarr/api/v3/queue/1');
	return { url, request: new Request(url, { headers }), fetch: vi.fn() };
}

describe('withForwardedApiKey', () => {
	it('keeps an internal call below BASE_PATH and hands on the key', async () => {
		const event = eventWith({ 'x-api-key': 'the-key' });
		await withForwardedApiKey(event as never)('/api/queue/1', { method: 'DELETE' });
		const [target, init] = event.fetch.mock.calls[0];
		expect(target).toBe('/cinephage/api/queue/1');
		expect(init.method).toBe('DELETE');
		expect(new Headers(init.headers).get('x-api-key')).toBe('the-key');
	});

	it('does so without a key as well', async () => {
		const event = eventWith({});
		await withForwardedApiKey(event as never)('/api/queue/1');
		expect(event.fetch.mock.calls[0][0]).toBe('/cinephage/api/queue/1');
	});
});
