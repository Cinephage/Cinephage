import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dnsLookup, undiciFetch, downloadNzb } = vi.hoisted(() => ({
	dnsLookup: vi.fn(),
	undiciFetch: vi.fn<(url: string) => Promise<Response>>(),
	downloadNzb: vi.fn()
}));

vi.mock('node:dns', () => ({ promises: { lookup: dnsLookup } }));
vi.mock('undici', async (importOriginal) => ({
	...(await importOriginal<typeof import('undici')>()),
	fetch: undiciFetch
}));
vi.mock('./SABnzbdProxy', () => ({
	SabnzbdApiError: class extends Error {},
	SABnzbdProxy: class {
		downloadNzb = downloadNzb;
	}
}));

const { SABnzbdClient } = await import('./SABnzbdClient.js');
const { clearLookupAnswersForTests } = await import('#lib/server/http/ssrf-protection.js');

const NZB = '<?xml version="1.0"?><nzb/>';
const HYDRA = 'http://hydra:5076';

function add(downloadUrl: string, trustedDownloadOrigin?: string) {
	const client = new SABnzbdClient({ host: 'sab', port: 8080, apiKey: 'k' } as never);
	return client.addDownload({ downloadUrl, trustedDownloadOrigin, category: 'music' });
}
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

describe('SABnzbd fetching an NZB itself', () => {
	beforeEach(() => {
		clearLookupAnswersForTests();
		dnsLookup
			.mockReset()
			.mockImplementation(async (host: string) => [
				{ address: host.includes('.') ? '93.184.216.34' : '192.168.1.5', family: 4 }
			]);
		undiciFetch.mockReset().mockImplementation(async () => new Response(NZB));
		downloadNzb.mockReset().mockResolvedValue({ status: true, nzo_ids: ['nzo'] });
	});

	it('follows public redirects', async () => {
		undiciFetch.mockResolvedValueOnce(redirect('https://cdn.example/1.nzb'));

		expect(await add('https://indexer.example/get')).toBe('nzo');
		expect(downloadNzb.mock.calls[0][0].toString()).toBe(NZB);
	});

	it.each(['http://router/admin', 'http://127.0.0.1/admin'])('refuses %s', async (url) => {
		await expect(add(url)).rejects.toThrow();
		expect(undiciFetch).not.toHaveBeenCalled();
	});

	it('refuses a redirect into the local network', async () => {
		undiciFetch.mockResolvedValueOnce(redirect('http://router/admin'));

		await expect(add('https://indexer.example/get')).rejects.toThrow('private IP');
		expect(undiciFetch).toHaveBeenCalledTimes(1);
	});

	it('fetches from a configured indexer on the local network, redirect included', async () => {
		undiciFetch.mockResolvedValueOnce(redirect('/file.nzb'));

		expect(await add(`${HYDRA}/get`, HYDRA)).toBe('nzo');
		expect(undiciFetch.mock.calls.map(([url]) => url)).toEqual([
			`${HYDRA}/get`,
			`${HYDRA}/file.nzb`
		]);
	});

	it('does not let a third party lead back to that indexer', async () => {
		undiciFetch
			.mockResolvedValueOnce(redirect('https://other.example/'))
			.mockResolvedValueOnce(redirect(`${HYDRA}/settings`));

		await expect(add(`${HYDRA}/get`, HYDRA)).rejects.toThrow('private IP');
		expect(undiciFetch).toHaveBeenCalledTimes(2);
	});

	it('fetches from an indexer on this machine, and from nothing else on it', async () => {
		const plain = vi.fn(async (url: string) =>
			url.endsWith('/get') ? new Response(NZB) : redirect('http://localhost:8080/admin')
		);
		vi.stubGlobal('fetch', plain);
		const local = 'http://localhost:5076';

		expect(await add(`${local}/get`, local)).toBe('nzo');
		await expect(add(`${local}/away`, local)).rejects.toThrow('Blocked hostname');
		await expect(add(`${local}/get`)).rejects.toThrow('Blocked hostname');
		undiciFetch.mockResolvedValueOnce(redirect(`${local}/get`));
		await expect(add('https://indexer.example/get', 'https://indexer.example')).rejects.toThrow(
			'Blocked hostname'
		);
		expect(plain).toHaveBeenCalledTimes(2);
		vi.unstubAllGlobals();
	});
});
