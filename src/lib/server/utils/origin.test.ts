import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isLocalNetworkOrigin, isTrustedOrigin, isTrustedRequestOrigin } from './origin.js';

const ENV_KEYS = ['BETTER_AUTH_TRUSTED_ORIGINS', 'BETTER_AUTH_URL', 'ORIGIN'] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
	for (const key of ENV_KEYS) {
		saved.set(key, process.env[key]);
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = saved.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('isTrustedOrigin', () => {
	it('does not trust an arbitrary private-network origin', () => {
		// The CSRF guard and Better Auth origin check must not accept a page
		// hosted on the LAN (or on another port of this same host, whose
		// cookies the browser still sends because SameSite ignores the port).
		expect(isLocalNetworkOrigin('http://192.168.1.5:8080')).toBe(true);
		expect(isTrustedOrigin('http://192.168.1.5:8080')).toBe(false);
		expect(isTrustedOrigin('http://127.0.0.1:9999')).toBe(false);
		expect(isTrustedOrigin('http://[::1]:9999')).toBe(false);
	});

	it('trusts an operator-configured origin exactly', () => {
		process.env.BETTER_AUTH_TRUSTED_ORIGINS = 'http://cinephage.local,http://192.168.1.100:3000';
		expect(isTrustedOrigin('http://cinephage.local')).toBe(true);
		expect(isTrustedOrigin('http://192.168.1.100:3000')).toBe(true);
		expect(isTrustedOrigin('http://192.168.1.100:3001')).toBe(false);
	});
});

describe('isTrustedRequestOrigin', () => {
	it('keeps local-network requests trusted for forwarded-header resolution', () => {
		expect(isTrustedRequestOrigin('http://192.168.1.5:3000')).toBe(true);
		expect(isTrustedRequestOrigin('https://media.example.com')).toBe(false);
	});
});
