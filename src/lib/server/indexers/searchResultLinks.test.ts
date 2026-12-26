import { describe, expect, it } from 'vitest';

import { redactSearchRelease, resolveGrabbedRelease } from './searchResultLinks.js';

const MAGNET = 'magnet:?xt=urn:btih:abc&tr=https%3A%2F%2Ftracker.example%2Fa%3Fpasskey%3DSECRET';

describe('search result links', () => {
	it('round-trips a magnet link, including the nested torrent field', () => {
		const shown = redactSearchRelease({
			title: 'Magnet',
			indexerId: 'idx-1',
			magnetUrl: MAGNET,
			torrent: { magnetUrl: MAGNET }
		});
		expect(JSON.stringify(shown)).not.toContain('SECRET');

		const resolved = resolveGrabbedRelease({
			title: 'Magnet',
			indexerId: 'idx-1',
			magnetUrl: shown.torrent!.magnetUrl
		});

		expect(resolved?.magnetUrl).toBe(MAGNET);
	});

	it('does not give the link of one indexer to another', () => {
		const shown = redactSearchRelease({
			title: 'Owned',
			indexerId: 'idx-1',
			downloadUrl: 'https://indexer.example/dl?apikey=SECRET'
		});

		expect(
			resolveGrabbedRelease({
				title: 'Owned',
				indexerId: 'idx-2',
				downloadUrl: shown.downloadUrl!
			})
		).toBeNull();
	});

	it('returns a release without redactions as it is', () => {
		const release = { title: 'Plain', downloadUrl: 'https://indexer.example/a.nzb' };

		expect(resolveGrabbedRelease(release)).toEqual(release);
	});
});

describe('search result links that look alike', () => {
	const result = (secret: string, page: number) => ({
		title: 'Alike',
		indexerId: 'idx-1',
		guid: `https://indexer.example/details/${page}`,
		downloadUrl: `https://indexer.example/dl?key=${secret}`
	});

	it('keeps them apart by guid', () => {
		const first = redactSearchRelease(result('ONE', 1));
		redactSearchRelease(result('TWO', 2));

		const resolved = resolveGrabbedRelease({
			title: 'Alike',
			indexerId: 'idx-1',
			guid: first.guid,
			downloadUrl: first.downloadUrl
		});

		expect(resolved?.downloadUrl).toContain('key=ONE');
	});

	it('does not guess when the guid is missing', () => {
		const shown = redactSearchRelease(result('ONE', 1));

		expect(
			resolveGrabbedRelease({
				title: 'Alike',
				indexerId: 'idx-1',
				downloadUrl: shown.downloadUrl
			})
		).toBeNull();
	});
});

describe('search result links, many alike', () => {
	it('keeps only the newest few', () => {
		const shown = Array.from({ length: 30 }, (_, page) =>
			redactSearchRelease({
				title: 'Crowd',
				indexerId: 'idx-1',
				guid: `https://indexer.example/details/${page}`,
				downloadUrl: `https://indexer.example/dl?key=${page}`
			})
		);
		const grab = (release: (typeof shown)[number]) =>
			resolveGrabbedRelease({ ...release, title: 'Crowd' });

		expect(grab(shown[0])).toBeNull();
		expect(grab(shown[29])?.downloadUrl).toBe('https://indexer.example/dl?key=29');
	});
});
