import { describe, expect, it } from 'vitest';

import { redactReleaseLinks, redactUrl } from './urlSecurity.js';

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
