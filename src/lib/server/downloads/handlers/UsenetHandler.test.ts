/**
 * A pushed release can come without an indexer id. SABnzbd then fetches the link
 * itself, and has to know that it belongs to an indexer the operator set up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrabRequest, ResolvedContext } from '../grab-types.js';

const addDownload = vi.fn();

vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => ({
		getClientForProtocol: async () => ({
			client: { id: 'client-1', name: 'SABnzbd', movieCategory: 'movies' },
			instance: { addDownload }
		})
	})
}));
vi.mock('#lib/server/downloadClients/monitoring/index.js', () => ({
	downloadMonitor: { addToQueue: async () => ({ id: 'queue-1' }) }
}));
vi.mock('#lib/server/monitoring/specifications/BlocklistSpecification.js', () => ({
	blocklistService: { addToBlocklist: vi.fn() }
}));
vi.mock('../nzb/index.js', () => ({ getNzbValidationService: vi.fn() }));
vi.mock('../nzb/NzbAvailabilityChecker.js', () => ({ checkNzbAvailability: vi.fn() }));
vi.mock('#lib/server/indexers/IndexerManager.js', () => ({
	getIndexerManager: async () => ({
		getEnabledIndexers: async () => [
			{
				getTrustedDownloadOrigin: (url: string) =>
					url.startsWith('http://hydra:5076/') ? 'http://hydra:5076' : undefined
			}
		]
	})
}));

const { UsenetHandler } = await import('./UsenetHandler.js');

const push = (downloadUrl: string) =>
	new UsenetHandler().handle(
		{
			release: { title: 'Example.2020.1080p.WEB-DL.H264-GRP', downloadUrl, protocol: 'usenet' },
			options: {}
		} as unknown as GrabRequest,
		{ movieId: 'movie-1', mediaType: 'movie' } as unknown as ResolvedContext
	);

describe('a pushed release without an indexer', () => {
	beforeEach(() => addDownload.mockReset().mockResolvedValue('nzo'));

	it.each([
		{ link: 'http://hydra:5076/get/1', origin: 'http://hydra:5076' },
		{ link: 'http://router/get/1', origin: undefined }
	])('hands $link over with the trusted origin $origin', async ({ link, origin }) => {
		expect(await push(link)).toMatchObject({ success: true });

		expect(addDownload).toHaveBeenCalledWith(
			expect.objectContaining({ downloadUrl: link, trustedDownloadOrigin: origin })
		);
	});
});
