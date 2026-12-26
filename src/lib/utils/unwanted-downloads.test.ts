import { describe, expect, it } from 'vitest';
import { downloadsInProgress, downloadsOfUnmonitored } from './unwanted-downloads.js';

const item = (id: string, episodeIds: string[] | null, status = 'downloading') => ({
	id,
	title: id,
	status,
	episodeIds
});

describe('downloadsInProgress', () => {
	it('leaves out what is complete, imported or seeding', () => {
		const items = ['queued', 'paused', 'completed', 'importing', 'seeding', 'seeding-imported'].map(
			(status) => item(status, null, status)
		);
		expect(downloadsInProgress(items).map((i) => i.id)).toEqual(['queued', 'paused']);
	});
});

describe('downloadsOfUnmonitored', () => {
	it('names only the downloads nobody wants since the change', () => {
		const items = [
			item('off', ['a', 'b']),
			item('pack with a wanted episode', ['a', 'c']),
			item('off before', ['d']),
			item('unknown', null),
			item('done', ['a'], 'seeding-imported')
		];
		const result = downloadsOfUnmonitored(items, new Set(['a', 'b']), (id) => id === 'c');
		expect(result.map((i) => i.id)).toEqual(['off']);
	});
});
