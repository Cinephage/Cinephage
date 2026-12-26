import { describe, expect, it } from 'vitest';
import { __testing } from './index.js';

const { isSensitiveObjectKey, redactString } = __testing;

/**
 * Regression coverage: the redaction predicate matched exact names and
 * `_`/`-` suffixes only, so camelCase compounds - the exact shape this
 * codebase uses in log payloads - passed through unredacted. SessionProxyService
 * logged `sessionToken: session.token` on every proxied playback segment.
 */
describe('log redaction', () => {
	it.each([
		'apiKey',
		'api_key',
		'api-key',
		'apiToken',
		'authToken',
		'accessToken',
		'refreshToken',
		'sessionToken',
		'adminPassword',
		'proxyPassword',
		'clientSecret',
		'indexerApiKey',
		'password',
		'cookie',
		'cookies',
		'mac',
		'rsskey',
		'sig',
		'hdnts'
	])('treats %s as sensitive', (key) => {
		expect(isSensitiveObjectKey(key)).toBe(true);
	});

	it.each([
		'title',
		'path',
		'resourceUrl',
		'provider',
		'contentType',
		'aggregate',
		'usemagnetlinks'
	])('leaves %s alone', (key) => {
		expect(isSensitiveObjectKey(key)).toBe(false);
	});

	it('redacts camelCase key/value pairs in log strings', () => {
		expect(redactString('sessionToken=abc123 provider=real-debrid')).toBe(
			'sessionToken=[REDACTED] provider=real-debrid'
		);
		expect(redactString('apiToken: xyz789')).toBe('apiToken=[REDACTED]');
	});

	it('still redacts query params and URL userinfo', () => {
		expect(redactString('GET /api/x?api_key=secret123&page=2')).toBe(
			'GET /api/x?api_key=[REDACTED]&page=2'
		);
		expect(redactString('http://user:pass@host/path')).toBe(
			'http://[REDACTED]:[REDACTED]@host/path'
		);
	});

	it('redacts the account in the path of an IPTV stream, cut short or not', () => {
		expect(redactString('Fetch of http://tv.example:8080/live/user/pass/12.ts failed')).toBe(
			'Fetch of http://tv.example:8080/live/[REDACTED]/[REDACTED]/12.ts failed'
		);
		expect(redactString('http://tv.example/timeshift/user/pa')).toBe(
			'http://tv.example/timeshift/[REDACTED]/[REDACTED]'
		);
		// Other paths with such a word in them say nothing secret.
		const harmless = 'https://api.example/3/movie/603 https://api.example/api/v1/live/channels/12';
		expect(redactString(harmless)).toBe(harmless);
	});
});

describe('log redaction of getnzb links', () => {
	it('redacts the key inside a log line', () => {
		expect(redactString('GET https://indexer.example/getnzb/abc.nzb&i=1&r=SECRET failed')).toBe(
			'GET https://indexer.example/getnzb/abc.nzb&i=1&r=[REDACTED] failed'
		);
	});
});

describe('log redaction of other r= link forms', () => {
	it.each([
		'https://indexer.example/nzb/abc?r=SECRET',
		'https://indexer.example/api?t=get&id=abc&r=SECRET'
	])('redacts %s', (url) => {
		expect(redactString(`Fetching NZB from URL ${url}`)).not.toContain('SECRET');
	});
});

describe('log redaction of parameter names containing a secret name', () => {
	it.each(['authkey', 'user_token', 'torrent_pass'])('redacts %s=', (name) => {
		expect(redactString(`GET https://tracker.example/dl?id=1&${name}=SECRET`)).not.toContain(
			'SECRET'
		);
	});
});

describe('log redaction of a very long parameter name', () => {
	it('stays fast', () => {
		const input = `https://tracker.example/dl?${'key'.repeat(30_000)}`;
		const start = performance.now();

		redactString(input);

		// Unbounded name matching takes several seconds here.
		expect(performance.now() - start).toBeLessThan(2000);
	});
});
