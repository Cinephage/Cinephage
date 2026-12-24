import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = vi.hoisted(() => ({ dir: '' }));
vi.mock('./constants.js', () => ({
	LOGO_REPO_PATH_PREFIX: 'data/channel-logos/',
	get LOGOS_DIR() {
		return join(root.dir, 'channel-logos');
	}
}));

const { LogoDownloadService } = await import('./LogoDownloadService');

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const logo = (name: string) => ({ type: 'blob', path: `data/channel-logos/fr/${name}.png` });

/** Lists three logos, and answers each of them with `answer`. */
function serve(answer: (init: RequestInit) => Promise<Response>) {
	fetchMock.mockImplementation(async (url, init) =>
		url.includes('/git/trees/')
			? Response.json({ tree: [logo('one'), logo('two'), logo('three')] })
			: answer(init)
	);
}

describe('LogoDownloadService', () => {
	beforeEach(() => {
		root.dir = mkdtempSync(join(tmpdir(), 'cinephage-logos-'));
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(root.dir, { recursive: true, force: true });
	});

	it('downloads every logo', async () => {
		serve(async () => new Response('png'));
		const service = new LogoDownloadService();

		await service.download();

		expect(await service.getStatus()).toEqual({ downloaded: true, count: 3, countries: 1 });
	});

	it('fails with the cause when no page listens to it', async () => {
		fetchMock.mockResolvedValue(new Response(null, { status: 403 }));

		await expect(new LogoDownloadService().download()).rejects.toThrow(
			/^Failed to fetch repository tree: 403$/
		);
	});

	it('stops a running download before it removes the logos', async () => {
		let asked = () => {};
		const firstLogo = new Promise<void>((resolve) => (asked = resolve));
		serve(
			(init) =>
				new Promise((_resolve, reject) => {
					init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
					asked();
				})
		);
		const service = new LogoDownloadService();
		const download = service.download().catch((error: Error) => error.message);
		await firstLogo;

		await service.remove();

		expect(await download).toBe('Download cancelled');
		expect(existsSync(join(root.dir, 'channel-logos'))).toBe(false);
		expect(service.progress.status).toBe('idle');
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
