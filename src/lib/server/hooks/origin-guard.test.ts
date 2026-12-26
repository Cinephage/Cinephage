import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';

const { getExternalUrl, warn } = vi.hoisted(() => ({ getExternalUrl: vi.fn(), warn: vi.fn() }));

vi.mock('#lib/server/settings/SystemSettingsService.js', () => ({
	getSystemSettingsService: () => ({ getExternalUrl })
}));
vi.mock('#lib/logging/index.js', () => ({ createChildLogger: () => ({ warn }) }));

const PUBLIC = 'https://cinephage.example.com';

let originGuard: typeof import('./origin-guard.js').originGuard;

async function send(origin: string | null, method = 'PUT') {
	const url = new URL('http://cinephage:3000/api/scoring-profiles');
	const request = new Request(url, { method });
	// `Origin` is a forbidden header name for some Request implementations.
	const headers = { get: (name: string) => (name === 'origin' ? origin : null) };
	const event = { url, request: { method: request.method, headers } } as unknown as RequestEvent;
	const resolve = vi.fn(async () => new Response('ok'));
	const response = await originGuard({ event, resolve } as unknown as Parameters<
		typeof originGuard
	>[0]);
	return { response, resolve };
}

beforeEach(async () => {
	for (const key of ['ORIGIN', 'BETTER_AUTH_URL', 'BETTER_AUTH_TRUSTED_ORIGINS']) {
		vi.stubEnv(key, undefined);
	}
	getExternalUrl.mockReset().mockResolvedValue(null);
	warn.mockReset();
	vi.resetModules();
	({ originGuard } = await import('./origin-guard.js'));
});

afterEach(() => vi.unstubAllEnvs());

describe('originGuard', () => {
	it('refuses an unknown address, says why and logs both addresses', async () => {
		const { response, resolve } = await send(PUBLIC);

		expect(resolve).not.toHaveBeenCalled();
		expect(response.status).toBe(403);
		const body = await response.json();
		expect(body).toMatchObject({ success: false, code: 'ORIGIN_NOT_TRUSTED' });
		expect(body.error).toContain(PUBLIC);
		expect(body.message).toBe(body.error);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ browserOrigin: PUBLIC, serverOrigin: 'http://cinephage:3000' }),
			expect.stringContaining('ORIGIN')
		);
	});

	it('logs repeated refusals once', async () => {
		await send(PUBLIC);
		await send('https://other.example.com');
		expect(warn).toHaveBeenCalledOnce();
	});

	it('accepts the External URL, whatever its trailing slash', async () => {
		getExternalUrl.mockResolvedValue(`${PUBLIC}/`);
		expect((await send(PUBLIC)).resolve).toHaveBeenCalledOnce();
	});

	it('does not accept another scheme, port or subdomain than the External URL', async () => {
		getExternalUrl.mockResolvedValue(PUBLIC);
		for (const origin of [
			'http://cinephage.example.com',
			`${PUBLIC}:8443`,
			'https://evil.cinephage.example.com',
			'null'
		]) {
			expect((await send(origin)).response.status, origin).toBe(403);
		}
	});

	it('accepts ORIGIN from the environment', async () => {
		vi.stubEnv('ORIGIN', PUBLIC);
		expect((await send(PUBLIC)).resolve).toHaveBeenCalledOnce();
	});

	it('lets the same address, clients without Origin and reads through', async () => {
		expect((await send('http://cinephage:3000')).resolve).toHaveBeenCalledOnce();
		expect((await send(null)).resolve).toHaveBeenCalledOnce();
		expect((await send(PUBLIC, 'GET')).resolve).toHaveBeenCalledOnce();
		expect(getExternalUrl).not.toHaveBeenCalled();
	});

	it('still refuses when the setting cannot be read', async () => {
		getExternalUrl.mockRejectedValue(new Error('no such table: settings'));
		expect((await send(PUBLIC)).response.status).toBe(403);
	});
});
