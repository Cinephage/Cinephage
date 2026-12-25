import { describe, expect, it } from 'vitest';

import { redactReleaseLinks, redactText, redactUrl } from './urlSecurity.js';

describe('redactUrl on getnzb links', () => {
	it.each([
		[
			'https://indexer.example/getnzb/abc.nzb&i=1&r=SECRET',
			'https://indexer.example/getnzb/abc.nzb&i=1&r=[REDACTED]'
		],
		[
			'https://indexer.example/getnzb/abc?r=SECRET&del=1',
			'https://indexer.example/getnzb/abc?r=[REDACTED]&del=1'
		],
		[
			'https://indexer.example/getnzb?id=abc&r=SECRET',
			'https://indexer.example/getnzb?id=abc&r=[REDACTED]'
		]
	])('redacts the key in %s', (input, expected) => {
		expect(redactUrl(input)).toBe(expected);
	});

	it.each([
		'https://indexer.example/nzb/abc?r=SECRET',
		'https://indexer.example/api?t=get&id=abc&r=SECRET',
		'https://indexer.example/rss?t=5000&r=SECRET',
		'https://tracker.example/download.php?id=1&torrent_pass=SECRET'
	])('redacts the key in %s', (input) => {
		expect(redactUrl(input)).not.toContain('SECRET');
	});

	it('redacts every tracker of a magnet and keeps them all', () => {
		const magnet =
			'magnet:?xt=urn:btih:abc' +
			'&tr=https%3A%2F%2Fone.example%2Fannounce' +
			'&tr=https%3A%2F%2Ftwo.example%2Fannounce%3Fpasskey%3DSECRET';

		const safe = redactUrl(magnet);

		expect(safe).not.toContain('SECRET');
		expect(new URL(safe).searchParams.getAll('tr')).toHaveLength(2);
	});

	it('redacts a link used as a download id', () => {
		const safe = redactReleaseLinks({
			downloadId: 'https://indexer.example/getnzb/abc?r=SECRET'
		});

		expect(safe.downloadId).not.toContain('SECRET');
	});

	it('leaves an r parameter on other links alone', () => {
		const url = 'https://indexer.example/details?r=2024';
		expect(redactUrl(url)).toBe(url);
	});

	it('redacts every link field of a release', () => {
		const link = 'https://indexer.example/getnzb/abc?r=SECRET';
		const safe = redactReleaseLinks({
			title: 'A',
			downloadUrl: link,
			guid: link,
			commentsUrl: link,
			indexerGuid: link,
			magnetUrl: null
		});
		expect(JSON.stringify(safe)).not.toContain('SECRET');
		expect(safe.magnetUrl).toBeNull();
	});
});

describe('redactText', () => {
	it('redacts links inside an error message', () => {
		expect(
			redactText('cannot fetch https://indexer.example/dl?id=1&apikey=SECRET: 404')
		).not.toContain('SECRET');
		expect(redactText('No download client')).toBe('No download client');
	});
});
