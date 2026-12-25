import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/indexers/restoreReleaseLinks.js', () => ({
	restoreReleaseLinks: vi.fn(async (release) => ({ ...release, downloadUrl: 'restored' }))
}));

const { GrabService } = await import('./GrabService.js');

describe('GrabService.grab with a redacted link', () => {
	it('restores the link before the release is used', async () => {
		const service = new GrabService();
		const grabUnlocked = vi.fn().mockResolvedValue({ success: true });
		Object.assign(service, { grabUnlocked });

		await service.grab({
			release: { title: 'A', downloadUrl: 'redacted', protocol: 'usenet' },
			target: { type: 'movie', movieId: 'm1' },
			options: {}
		} as never);

		expect(grabUnlocked.mock.calls[0][0].release.downloadUrl).toBe('restored');
	});
});
