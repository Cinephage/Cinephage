import { hostname } from 'node:os';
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

	const at = (address: string) =>
		dnsLookup.mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }]);

	it.each([
		['a VPN such as Tailscale', 'http://nas.example.ts.net:5076', '100.101.102.103'],
		['a local IPv6 address', 'http://nas.example:5076', 'fd12:3456::5'],
		['this machine by its short name', 'http://media:5076', '127.0.1.1'],
		['this machine by its full name', 'http://media.localdomain:5076', '127.0.1.1'],
		['this machine by its own name', `http://${hostname().toLowerCase()}:5076`, '127.0.1.1']
	])('fetches from a configured indexer on %s', async (_where, origin, address) => {
		at(address);

		expect(await add(`${origin}/get`, origin)).toBe('nzo');
		await expect(add(`${origin}/get`)).rejects.toThrow('private IP');
		await expect(add(`${origin}/get`, 'http://other:5076')).rejects.toThrow('private IP');
		expect(undiciFetch).toHaveBeenCalledTimes(1);
	});

	it.each(['100.101.102.103', '[fd12:3456::5]'])(
		'fetches from a configured indexer at %s, and from nothing else there',
		async (host) => {
			const plain = vi.fn(async (url: string) =>
				url.endsWith('/get') ? new Response(NZB) : redirect(`http://${host}:8080/admin`)
			);
			vi.stubGlobal('fetch', plain);
			const origin = `http://${host}:5076`;

			expect(await add(`${origin}/get`, origin)).toBe('nzo');
			await expect(add(`${origin}/away`, origin)).rejects.toThrow('Private/internal IP');
			await expect(add(`${origin}/get`)).rejects.toThrow('Private/internal IP');
			expect(plain).toHaveBeenCalledTimes(2);
			vi.unstubAllGlobals();
		}
	);

	it.each([
		['this machine under a public name', '127.0.0.1'],
		['this machine under a public name, over IPv6', '::1'],
		['this machine under a public name, as Debian writes it', '127.0.1.1'],
		['a link-local address', '169.254.169.254'],
		['a link-local IPv6 address', 'fe80::1'],
		['the metadata service of AWS', 'fd00:ec2::254'],
		['the metadata service of AWS, written in full', 'fd00:0ec2:0:0:0:0:0:0254'],
		['the metadata service of Alibaba Cloud', '100.100.100.200'],
		['the address after the VPN range', '100.128.0.1', false]
	])('decides on a configured indexer at %s', async (_where, address, refused = true) => {
		const origin = 'http://indexer.example:5076';
		at(address);

		const result = add(`${origin}/get`, origin);

		if (refused) await expect(result).rejects.toThrow('private IP');
		else expect(await result).toBe('nzo');
		expect(undiciFetch).toHaveBeenCalledTimes(refused ? 0 : 1);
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
