import { beforeEach, describe, expect, it, vi } from 'vitest';

import { redactUrl } from '#lib/server/utils/urlSecurity.js';
import { UnifiedIndexer } from './runtime/UnifiedIndexer.js';
import { restoreReleaseLinks } from './restoreReleaseLinks.js';

const getIndexerInstance = vi.fn();
const getIndexers = vi.fn();

vi.mock('./IndexerManager.js', () => ({
	getIndexerManager: async () => ({ getIndexerInstance, getIndexers })
}));

/** The real restore logic on an object that only has what it reads. */
const indexer = Object.assign(Object.create(UnifiedIndexer.prototype), {
	settings: { apikey: 'SECRET' },
	log: { debug: vi.fn(), warn: vi.fn() }
});

describe('restoreReleaseLinks', () => {
	beforeEach(() => {
		getIndexerInstance.mockReset().mockResolvedValue(indexer);
		getIndexers.mockReset().mockResolvedValue([{ id: 'idx-1', name: 'Example' }]);
	});

	it.each([
		'https://indexer.example/getnzb/abc.nzb&i=1&r=SECRET',
		'https://indexer.example/getnzb/abc?r=SECRET&del=1',
		'https://indexer.example/api?t=get&id=abc&apikey=SECRET'
	])('round-trips a redacted search result: %s', async (link) => {
		const sent = redactUrl(link);
		expect(sent).not.toContain('SECRET');

		const restored = await restoreReleaseLinks({ indexerId: 'idx-1', downloadUrl: sent });

		expect(restored.downloadUrl).toBe(link);
	});

	it('finds the indexer by name when there is no id', async () => {
		const link = 'https://indexer.example/getnzb/abc?r=SECRET';

		const restored = await restoreReleaseLinks({
			indexerName: 'Example',
			downloadUrl: redactUrl(link)
		});

		expect(getIndexerInstance).toHaveBeenCalledWith('idx-1');
		expect(restored.downloadUrl).toBe(link);
	});

	it('does not look anything up for a link without a redaction', async () => {
		const release = { indexerId: 'idx-1', downloadUrl: 'https://indexer.example/a.nzb' };

		expect(await restoreReleaseLinks(release)).toBe(release);
		expect(getIndexerInstance).not.toHaveBeenCalled();
	});
});
