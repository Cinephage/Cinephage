import { beforeEach, describe, expect, it, vi } from 'vitest';

const manager = { getIndexerInstance: vi.fn(), getEnabledIndexers: vi.fn() };
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => manager
}));

const { findTrustedDownloadOrigin } = await import('./trustedDownloadOrigin.js');

const indexer = (origin: string) => ({
	getTrustedDownloadOrigin: (url: string) => (new URL(url).origin === origin ? origin : undefined)
});

describe('findTrustedDownloadOrigin', () => {
	beforeEach(() => {
		manager.getIndexerInstance.mockReset().mockResolvedValue(indexer('http://hydra:5076'));
		manager.getEnabledIndexers
			.mockReset()
			.mockResolvedValue([indexer('http://a:1'), indexer('http://hydra:5076')]);
	});

	it('asks the indexer of the release only', async () => {
		expect(await findTrustedDownloadOrigin('http://hydra:5076/1', 'i')).toBe('http://hydra:5076');
		expect(await findTrustedDownloadOrigin('http://a:1/1', 'i')).toBeUndefined();
	});

	it('compares a release without an indexer with all of them', async () => {
		expect(await findTrustedDownloadOrigin('http://hydra:5076/1', null)).toBe('http://hydra:5076');
		expect(await findTrustedDownloadOrigin('http://router/1', null)).toBeUndefined();
	});

	it('trusts nothing when the indexers cannot be read', async () => {
		manager.getEnabledIndexers.mockRejectedValue(new Error('database is locked'));
		expect(await findTrustedDownloadOrigin('http://hydra:5076/1', undefined)).toBeUndefined();
	});
});
