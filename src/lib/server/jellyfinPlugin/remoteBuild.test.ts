import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ensureRemotePluginBuild,
	remotePluginDistDir,
	resetRemotePluginBuildCache
} from './remoteBuild.js';

function isGithubApiUrl(input: RequestInfo | URL): boolean {
	try {
		return new URL(String(input)).hostname === 'api.github.com';
	} catch {
		return false;
	}
}

function fakeDistZip(): Buffer {
	const zip = new AdmZip();
	zip.addFile('12.4.0.0/manifest.json', Buffer.from('[]'));
	return zip.toBuffer();
}

describe('ensureRemotePluginBuild', () => {
	let dataDir: string;
	const originalDataDir = process.env.DATA_DIR;
	const originalFetch = global.fetch;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), 'cinephage-remote-plugin-'));
		process.env.DATA_DIR = dataDir;
		resetRemotePluginBuildCache();
	});

	afterEach(async () => {
		process.env.DATA_DIR = originalDataDir;
		global.fetch = originalFetch;
		resetRemotePluginBuildCache();
		await rm(dataDir, { recursive: true, force: true });
	});

	it('downloads the latest release asset and extracts it into the data directory', async () => {
		const zipBytes = fakeDistZip();
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			if (isGithubApiUrl(input)) {
				return new Response(
					JSON.stringify({
						assets: [
							{
								name: 'jellyfin-plugin-dist.zip',
								browser_download_url: 'https://example.test/jellyfin-plugin-dist.zip'
							}
						]
					}),
					{ status: 200 }
				);
			}
			return new Response(new Uint8Array(zipBytes), { status: 200 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		expect(await ensureRemotePluginBuild()).toBe(true);

		const manifest = await readFile(
			join(remotePluginDistDir(), '12.4.0.0', 'manifest.json'),
			'utf8'
		);
		expect(manifest).toBe('[]');
	});

	it('does not retry within the backoff window after a failure', async () => {
		const fetchMock = vi.fn(async () => new Response('nope', { status: 500 }));
		global.fetch = fetchMock as unknown as typeof fetch;

		expect(await ensureRemotePluginBuild()).toBe(false);
		expect(await ensureRemotePluginBuild()).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('returns false when the latest release has no plugin build asset', async () => {
		const fetchMock = vi.fn(
			async () => new Response(JSON.stringify({ assets: [] }), { status: 200 })
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		expect(await ensureRemotePluginBuild()).toBe(false);
	});

	it('returns false when the asset download itself fails', async () => {
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			if (isGithubApiUrl(input)) {
				return new Response(
					JSON.stringify({
						assets: [
							{
								name: 'jellyfin-plugin-dist.zip',
								browser_download_url: 'https://example.test/jellyfin-plugin-dist.zip'
							}
						]
					}),
					{ status: 200 }
				);
			}
			return new Response('nope', { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		expect(await ensureRemotePluginBuild()).toBe(false);
	});
});
