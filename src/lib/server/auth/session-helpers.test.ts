import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	applyCookieSecurity,
	shouldSecureCookies,
	setAuthenticatedLocals
} from './session-helpers.js';
import type { Handle } from '@sveltejs/kit/hooks';
import type { AuthSessionRecord, AuthSessionUser } from './auth.js';

type RequestEvent = Parameters<Handle>[0]['event'];

const HTTPS_BASE = 'https://cinephage.example.test';

/**
 * `event.url` is what SvelteKit hands the hook; with adapter-node it can be
 * rewritten from the ORIGIN env var, which is why the cookie decision does not
 * trust it. The real client-facing origin arrives in the Host header, so the
 * fixtures always set it explicitly.
 */
function makeEvent(url: string, headers: Record<string, string> = {}): RequestEvent {
	return {
		url: new URL(url),
		request: new Request(url, { headers })
	} as unknown as RequestEvent;
}

function lanEvent(host = '192.168.11.47:3000', extra: Record<string, string> = {}): RequestEvent {
	return makeEvent(`http://${host}/api/auth/sign-in/username`, { host, ...extra });
}

function responseWith(cookies: string[]): Response {
	const headers = new Headers();
	for (const cookie of cookies) headers.append('set-cookie', cookie);
	return new Response(null, { headers });
}

const originalEnv = { ...process.env };

beforeEach(() => {
	process.env.BETTER_AUTH_URL = HTTPS_BASE;
	delete process.env.BETTER_AUTH_DISABLE_SECURE_COOKIES;
	delete process.env.PROTOCOL_HEADER;
});

afterEach(() => {
	process.env = { ...originalEnv };
});

describe('shouldSecureCookies', () => {
	it('is false for a direct plain-HTTP LAN request even with an https base URL', () => {
		// The #720 configuration: https External URL, LAN browser on http.
		expect(shouldSecureCookies(lanEvent())).toBe(false);
	});

	it('is true for an https base URL reached on a public host', () => {
		const event = makeEvent(`${HTTPS_BASE}/login`, { host: 'cinephage.example.test' });
		expect(shouldSecureCookies(event)).toBe(true);
	});

	it('is true for a LAN host behind a TLS-terminating proxy', () => {
		expect(
			shouldSecureCookies(lanEvent('192.168.11.47:3000', { 'x-forwarded-proto': 'https' }))
		).toBe(true);
	});

	it('is false when the base URL is http, however the request arrives', () => {
		process.env.BETTER_AUTH_URL = 'http://192.168.11.47:3000';
		const event = makeEvent('http://cinephage.example.test/login', {
			host: 'cinephage.example.test'
		});
		expect(shouldSecureCookies(event)).toBe(false);
	});

	it('never secures when BETTER_AUTH_DISABLE_SECURE_COOKIES=true', () => {
		process.env.BETTER_AUTH_DISABLE_SECURE_COOKIES = 'true';
		const event = makeEvent(`${HTTPS_BASE}/login`, { host: 'cinephage.example.test' });
		expect(shouldSecureCookies(event)).toBe(false);
	});

	it('classifies by the Host header, not by an ORIGIN-overridden event.url', () => {
		// adapter-node rewrites event.url from ORIGIN and server.js reports the
		// socket protocol in its own header: a proxy URL in event.url must not
		// make a direct LAN request look proxied.
		process.env.PROTOCOL_HEADER = 'x-cinephage-proto';
		const event = makeEvent(`${HTTPS_BASE}/login`, {
			host: '192.168.11.47:3000',
			'x-cinephage-proto': 'http'
		});
		expect(event.url.origin).toBe(HTTPS_BASE);
		expect(shouldSecureCookies(event)).toBe(false);
	});

	it('honours PROTOCOL_HEADER over the URL scheme', () => {
		process.env.PROTOCOL_HEADER = 'x-cinephage-proto';
		const event = lanEvent('192.168.11.47:3000', { 'x-cinephage-proto': 'https' });
		expect(shouldSecureCookies(event)).toBe(true);
	});
});

describe('applyCookieSecurity', () => {
	it('drops Secure and the name prefix for a direct plain-HTTP LAN request', () => {
		const response = responseWith([
			'__Secure-cinephage.session_token=abc; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax'
		]);

		const result = applyCookieSecurity(lanEvent(), response);

		expect(result.headers.getSetCookie()).toEqual([
			'cinephage.session_token=abc; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax'
		]);
	});

	it('adds Secure for a proxied https request, keeping the plain name', () => {
		const response = responseWith(['cinephage.session_token=abc; Path=/; HttpOnly; SameSite=Lax']);
		const event = makeEvent(`${HTTPS_BASE}/login`, { host: 'cinephage.example.test' });

		const result = applyCookieSecurity(event, response);

		expect(result.headers.getSetCookie()).toEqual([
			'cinephage.session_token=abc; Path=/; HttpOnly; SameSite=Lax; Secure'
		]);
	});

	it('normalises the __Host- prefix too, and every cookie in one response', () => {
		const response = responseWith([
			'__Host-cinephage.csrf=xyz; Path=/; Secure',
			'plain=value; Path=/'
		]);

		const result = applyCookieSecurity(lanEvent(), response);

		expect(result.headers.getSetCookie()).toEqual([
			'cinephage.csrf=xyz; Path=/',
			'plain=value; Path=/'
		]);
	});

	it('returns the same response when nothing changes', () => {
		const response = responseWith(['plain=value; Path=/']);
		expect(applyCookieSecurity(lanEvent(), response)).toBe(response);
	});

	it('is a no-op when the response sets no cookies', () => {
		const response = new Response('ok');
		expect(applyCookieSecurity(lanEvent(), response)).toBe(response);
	});
});

describe('setAuthenticatedLocals', () => {
	function makeLocalsEvent(): RequestEvent & { locals: Record<string, unknown> } {
		return {
			locals: {},
			cookies: {
				get: vi.fn().mockReturnValue(undefined),
				set: vi.fn()
			}
		} as unknown as RequestEvent & { locals: Record<string, unknown> };
	}

	function makeSession(language = 'en'): {
		user: AuthSessionUser;
		session: AuthSessionRecord;
	} {
		return {
			user: { id: 'user-1', language } as unknown as AuthSessionUser,
			session: { id: 'session-1' } as unknown as AuthSessionRecord
		};
	}

	// Issue #624: a non-browser, API-key-authenticated client has no use for
	// browser interface cookies, and seeding the theme cookie in particular is
	// fire-and-forget work that calls cookies.set() after an async DB lookup -
	// landing after the response was already sent crashed the whole process.
	it('never touches cookies for an API-key-authenticated session', () => {
		const event = makeLocalsEvent();

		setAuthenticatedLocals(event, makeSession(), 'some-api-key');

		expect(event.cookies.set).not.toHaveBeenCalled();
	});

	it('still seeds the locale cookie for a real browser (cookie) session', () => {
		const event = makeLocalsEvent();

		setAuthenticatedLocals(event, makeSession('en'), null);

		expect(event.cookies.set).toHaveBeenCalledWith(
			'PARAGLIDE_LOCALE',
			'en',
			expect.objectContaining({ path: '/', httpOnly: false })
		);
	});
});
