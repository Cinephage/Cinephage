import { describe, expect, it } from 'vitest';
import {
	BASE_PATH,
	ensureBasePathInUrl,
	ensureBaseInUrl,
	joinBasePath,
	joinUrlPath,
	normalizeBasePath,
	stripBase,
	stripBasePath,
	withBase
} from './paths.js';

describe('normalizeBasePath', () => {
	it.each([
		[undefined, ''],
		[null, ''],
		['', ''],
		['   ', ''],
		['/', ''],
		['///', '']
	])('treats %j as the root', (raw, expected) => {
		expect(normalizeBasePath(raw)).toBe(expected);
	});

	it.each([
		['/cinephage', '/cinephage'],
		['cinephage', '/cinephage'],
		['/cinephage/', '/cinephage'],
		['  /cinephage//  ', '/cinephage'],
		['//apps//cinephage/', '/apps/cinephage'],
		['/a-b_c.d~e', '/a-b_c.d~e']
	])('normalizes %j to %j', (raw, expected) => {
		expect(normalizeBasePath(raw)).toBe(expected);
	});

	it.each([
		'/cin?x=1',
		'/cin#top',
		'https://example.com/cin',
		'/my app',
		'\\cin',
		'/a/../b',
		'/./cin'
	])('rejects %j', (raw) => {
		expect(() => normalizeBasePath(raw)).toThrow(/Invalid BASE_PATH/);
	});
});

describe('joinBasePath', () => {
	it('leaves every path alone at the root', () => {
		for (const path of ['/', '/api/health', '/?tab=a', 'https://x.test/a', 'rel']) {
			expect(joinBasePath('', path)).toBe(path);
		}
	});

	it.each([
		['/api/health', '/cin/api/health'],
		['/library/movies?sort=title#top', '/cin/library/movies?sort=title#top'],
		['/', '/cin/'],
		['/?tab=a', '/cin/?tab=a'],
		['/#top', '/cin/#top'],
		['/logo.png', '/cin/logo.png']
	])('prefixes %j', (path, expected) => {
		expect(joinBasePath('/cin', path)).toBe(expected);
	});

	it.each([
		'https://example.com/api',
		'//cdn.example.com/x.js',
		'relative/path',
		'./here',
		'?q=1',
		'#anchor',
		'data:image/png;base64,AAAA',
		'blob:https://example.com/1',
		''
	])('passes %j through untouched', (path) => {
		expect(joinBasePath('/cin', path)).toBe(path);
	});

	it('does not try to detect an existing prefix', () => {
		// A route could legitimately start with the base segment, so the helper
		// must stay a plain join; callers pass root-relative paths only.
		expect(joinBasePath('/cin', '/cin/x')).toBe('/cin/cin/x');
	});
});

describe('stripBasePath', () => {
	it('is the identity at the root', () => {
		expect(stripBasePath('', '/api/health')).toBe('/api/health');
		expect(stripBasePath('', '/')).toBe('/');
	});

	it.each([
		['/cin', '/'],
		['/cin/', '/'],
		['/cin/api/health', '/api/health'],
		['/cin/login/oidc', '/login/oidc']
	])('strips the base from %j', (pathname, expected) => {
		expect(stripBasePath('/cin', pathname)).toBe(expected);
	});

	it('only matches on a segment boundary', () => {
		expect(stripBasePath('/cin', '/cinema')).toBe('/cinema');
		expect(stripBasePath('/cin', '/cinephage/api')).toBe('/cinephage/api');
	});

	it('leaves paths outside the base unchanged', () => {
		expect(stripBasePath('/cin', '/api/health')).toBe('/api/health');
	});

	it('round-trips with joinBasePath', () => {
		for (const path of ['/', '/api/x', '/a/b/c']) {
			expect(stripBasePath('/apps/cin', joinBasePath('/apps/cin', path))).toBe(path);
		}
	});
});

describe('bound helpers', () => {
	it('use the build base path', () => {
		// The test build is made without BASE_PATH unless one is exported, so
		// assert against whatever this build was given.
		expect(withBase('/api/x')).toBe(joinBasePath(BASE_PATH, '/api/x'));
		expect(stripBase(withBase('/api/x'))).toBe('/api/x');
	});
});

describe('joinUrlPath', () => {
	it('joins an app path onto an origin', () => {
		expect(joinUrlPath('https://example.com', '/api/health')).toBe(
			'https://example.com/api/health'
		);
		expect(joinUrlPath('https://example.com/', '/api/health')).toBe(
			'https://example.com/api/health'
		);
	});

	it("keeps the URL's own path, so a prefix is added once", () => {
		expect(joinUrlPath('https://example.com/cinephage', '/api/health')).toBe(
			'https://example.com/cinephage/api/health'
		);
		expect(joinUrlPath('https://example.com/outer/cin', '/api/health')).toBe(
			'https://example.com/outer/cin/api/health'
		);
	});

	it("carries the path query and fragment, replacing the URL's own", () => {
		expect(joinUrlPath('https://example.com/cin?stale=1#old', '/feed.ics?api_key=abc#top')).toBe(
			'https://example.com/cin/feed.ics?api_key=abc#top'
		);
	});

	it('round-trips with withBase', () => {
		expect(joinUrlPath('https://example.com', withBase('/api/x'))).toBe(
			`https://example.com${withBase('/api/x')}`
		);
	});
});

describe('ensureBasePathInUrl', () => {
	it('only trims a trailing slash at the root', () => {
		expect(ensureBasePathInUrl('', 'https://example.com/')).toBe('https://example.com');
		expect(ensureBasePathInUrl('', 'https://example.com/sub')).toBe('https://example.com/sub');
	});

	it.each([
		['https://example.com', 'https://example.com/cin'],
		['https://example.com/', 'https://example.com/cin'],
		['http://10.0.0.5:3000', 'http://10.0.0.5:3000/cin'],
		['https://example.com/cin', 'https://example.com/cin'],
		['https://example.com/cin/', 'https://example.com/cin'],
		['https://example.com/outer/cin', 'https://example.com/outer/cin'],
		['https://example.com/outer', 'https://example.com/outer/cin']
	])('makes %j end with the base', (url, expected) => {
		expect(ensureBasePathInUrl('/cin', url)).toBe(expected);
	});

	it('leaves unparseable values alone', () => {
		expect(ensureBasePathInUrl('/cin', 'not a url')).toBe('not a url');
	});

	it('bound helper uses the build base path', () => {
		expect(ensureBaseInUrl('https://example.com')).toBe(
			ensureBasePathInUrl(BASE_PATH, 'https://example.com')
		);
	});
});

describe('withBase with optional values', () => {
	it('passes null, undefined and empty strings through', () => {
		expect(withBase(null)).toBeNull();
		expect(withBase(undefined)).toBeUndefined();
		expect(withBase('')).toBe('');
	});
});
