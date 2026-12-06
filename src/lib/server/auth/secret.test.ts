import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEYS = [
	'BETTER_AUTH_SECRET',
	'BETTER_AUTH_URL',
	'ORIGIN',
	'VITE_SSR_BUILD',
	'VITEST',
	'NODE_ENV'
] as const;

let originalEnv: Record<(typeof KEYS)[number], string | undefined>;

async function loadSecretModule() {
	vi.resetModules();
	return import('./secret.ts');
}

function resetAuthEnv() {
	for (const key of KEYS) {
		delete process.env[key];
	}
}

describe('getAuthSecret', () => {
	beforeEach(() => {
		originalEnv = {
			BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
			BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
			ORIGIN: process.env.ORIGIN,
			VITE_SSR_BUILD: process.env.VITE_SSR_BUILD,
			VITEST: process.env.VITEST,
			NODE_ENV: process.env.NODE_ENV
		};
		resetAuthEnv();
	});

	afterEach(() => {
		resetAuthEnv();
		for (const key of KEYS) {
			const value = originalEnv[key];
			if (value !== undefined) {
				process.env[key] = value;
			}
		}
	});

	it('returns BETTER_AUTH_SECRET when explicitly provided', async () => {
		process.env.BETTER_AUTH_SECRET = 'explicit-secret';
		const mod = await loadSecretModule();
		expect(mod.getAuthSecret()).toBe('explicit-secret');
	});

	it('returns build placeholder in SSR build context', async () => {
		process.env.VITE_SSR_BUILD = '1';
		const mod = await loadSecretModule();
		expect(mod.getAuthSecret()).toBe('build-time-placeholder-do-not-use-in-production');
	});

	it('returns build placeholder in vitest context', async () => {
		process.env.VITEST = 'true';
		const mod = await loadSecretModule();
		expect(mod.getAuthSecret()).toBe('build-time-placeholder-do-not-use-in-production');
	});

	it('throws in runtime when BETTER_AUTH_SECRET is missing', async () => {
		process.env.NODE_ENV = 'production';
		const mod = await loadSecretModule();
		expect(() => mod.getAuthSecret()).toThrowError(/BETTER_AUTH_SECRET is not set/);
	});
});

describe('getBaseURL', () => {
	beforeEach(() => {
		originalEnv = {
			BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
			BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
			ORIGIN: process.env.ORIGIN,
			VITE_SSR_BUILD: process.env.VITE_SSR_BUILD,
			VITEST: process.env.VITEST,
			NODE_ENV: process.env.NODE_ENV
		};
		resetAuthEnv();
	});

	afterEach(() => {
		resetAuthEnv();
		for (const key of KEYS) {
			const value = originalEnv[key];
			if (value !== undefined) {
				process.env[key] = value;
			}
		}
	});

	it('prefers BETTER_AUTH_URL over ORIGIN', async () => {
		process.env.BETTER_AUTH_URL = 'http://auth.example.com/';
		process.env.ORIGIN = 'http://origin.example.com/';
		const mod = await loadSecretModule();
		expect(mod.getBaseURL()).toBe('http://auth.example.com');
	});

	it('falls back to ORIGIN when BETTER_AUTH_URL is unset', async () => {
		process.env.ORIGIN = 'http://192.168.1.6:3000/';
		const mod = await loadSecretModule();
		expect(mod.getBaseURL()).toBe('http://192.168.1.6:3000');
	});
});

describe('getAuthBaseURL and the OIDC redirect URI', () => {
	beforeEach(() => {
		originalEnv = {
			BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
			BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
			ORIGIN: process.env.ORIGIN,
			VITE_SSR_BUILD: process.env.VITE_SSR_BUILD,
			VITEST: process.env.VITEST,
			NODE_ENV: process.env.NODE_ENV
		};
		resetAuthEnv();
	});

	afterEach(() => {
		vi.doUnmock('#lib/paths.js');
		resetAuthEnv();
		for (const key of KEYS) {
			const value = originalEnv[key];
			if (value !== undefined) {
				process.env[key] = value;
			}
		}
	});

	/** Load secret.ts and oidc-client.ts as if the app was built for `base`. */
	async function loadForBase(base: string) {
		vi.resetModules();
		const actual = await vi.importActual<typeof import('#lib/paths.js')>('#lib/paths.js');
		vi.doMock('#lib/paths.js', () => ({
			...actual,
			BASE_PATH: base,
			withBase: (path: string) => actual.joinBasePath(base, path),
			absoluteAppUrl: (origin: string, path: string) =>
				origin.replace(/\/+$/, '') + actual.joinBasePath(base, path)
		}));
		const secret = await import('./secret.ts');
		const oidc = await import('./oidc-client.ts');
		return { secret, oidc };
	}

	it('keeps the configured URL unchanged for a root build', async () => {
		process.env.BETTER_AUTH_URL = 'https://media.example.com/';
		const { secret, oidc } = await loadForBase('');
		expect(secret.getAuthBaseURL()).toBe('https://media.example.com');
		expect(oidc.getOidcRedirectUri()).toBe('https://media.example.com/api/auth/oidc/callback');
	});

	it('hands better-auth the bare origin under a base path', async () => {
		// better-auth would treat a URL with a path as the full auth endpoint.
		process.env.BETTER_AUTH_URL = 'https://example.com/cinephage';
		const { secret } = await loadForBase('/cinephage');
		expect(secret.getAuthBaseURL()).toBe('https://example.com');
	});

	it('puts the base path into the OIDC redirect URI exactly once', async () => {
		for (const configured of ['https://example.com', 'https://example.com/cinephage']) {
			process.env.BETTER_AUTH_URL = configured;
			const { oidc } = await loadForBase('/cinephage');
			expect(oidc.getOidcRedirectUri()).toBe(
				'https://example.com/cinephage/api/auth/oidc/callback'
			);
		}
	});
});
