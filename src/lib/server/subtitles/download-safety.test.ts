import { describe, expect, it } from 'vitest';
import { assertSubtitleDownloadUrlSafe } from './download-safety.js';

describe('assertSubtitleDownloadUrlSafe', () => {
	it('rejects loopback and link-local download URLs', async () => {
		await expect(
			assertSubtitleDownloadUrlSafe({
				downloadUrl: 'http://127.0.0.1/private.srt',
				providerSubtitleId: 'x'
			})
		).rejects.toThrow('Unsafe subtitle download URL');

		await expect(
			assertSubtitleDownloadUrlSafe({
				downloadUrl: undefined,
				providerSubtitleId: 'http://169.254.169.254/latest/meta-data/'
			})
		).rejects.toThrow('Unsafe subtitle download URL');
	});

	it('rejects a loopback providerSubtitleId even when downloadUrl is public', async () => {
		// The guard used to stop at the first http field (`??`), so a safe
		// downloadUrl hid a hostile providerSubtitleId that SubDL/Subf2m fetch
		// in preference to it.
		await expect(
			assertSubtitleDownloadUrlSafe({
				downloadUrl: 'https://example.com/a.srt',
				providerSubtitleId: 'http://127.0.0.1/private.srt'
			})
		).rejects.toThrow('Unsafe subtitle download URL');
	});

	it('accepts a public literal address', async () => {
		await expect(
			assertSubtitleDownloadUrlSafe({
				downloadUrl: 'https://93.184.216.34/sub.srt',
				providerSubtitleId: 'x'
			})
		).resolves.toBeUndefined();
	});

	it('ignores opaque provider ids', async () => {
		await expect(
			assertSubtitleDownloadUrlSafe({ downloadUrl: undefined, providerSubtitleId: '12345' })
		).resolves.toBeUndefined();
	});
});
