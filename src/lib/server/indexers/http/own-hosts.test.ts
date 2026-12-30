import { describe, expect, it } from 'vitest';
import { headersForHost, isOwnHost } from './own-hosts.js';

describe('isOwnHost', () => {
	it.each([
		['https://tracker.example/dl/1', true],
		['http://tracker.example/dl/1', true],
		['https://www.tracker.example/dl/1', true],
		['https://dl.tracker.example/1', true],
		['http://nas:9117/dl/1', true],
		// Another service on the same machine, and names that only look alike.
		['http://nas:8080/dl/1', false],
		['https://tracker.example:8443/dl/1', false],
		['https://eviltracker.example/1', false],
		['https://tracker.example.evil.example/1', false],
		['https://tracker.example@evil.example/1', false],
		['not a url', false]
	])('%s -> %s', (url, expected) => {
		expect(isOwnHost(url, ['https://www.tracker.example/', 'http://nas:9117'])).toBe(expected);
	});
});

describe('headersForHost', () => {
	const headers = {
		accept: '*/*',
		'User-Agent': 'browser',
		cookie: 'uid=1',
		'X-API-KEY': 'KEY',
		Referer: 'https://tracker.example/t/1?key=KEY'
	};

	it('leaves them alone for the indexer', () => {
		expect(headersForHost(headers, 'https://tracker.example/1', ['https://tracker.example'])).toBe(
			headers
		);
	});

	it('keeps nothing of the account for another host', () => {
		expect(headersForHost(headers, 'https://other.example/1', ['https://tracker.example'])).toEqual(
			{ accept: '*/*', 'User-Agent': 'browser', Referer: 'https://tracker.example/' }
		);
	});
});
