import { getEventListeners } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dnsLookupMock = vi.hoisted(() => vi.fn());

vi.mock('node:dns', () => ({
	promises: { lookup: dnsLookupMock }
}));

import { fetchWithTimeout, isPrivateIp, resolveAndValidateUrl } from './ssrf-protection';

describe('fetchWithTimeout signal handling', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		dnsLookupMock.mockReset();
	});

	it('composes the supplied signal with the timeout signal', async () => {
		const external = new AbortController();
		let requestSignal: AbortSignal | undefined;
		vi.stubGlobal(
			'fetch',
			vi.fn((_url: string, options: RequestInit) => {
				requestSignal = options.signal as AbortSignal;
				return new Promise<Response>((_resolve, reject) => {
					requestSignal?.addEventListener(
						'abort',
						() => reject(new DOMException('Aborted', 'AbortError')),
						{
							once: true
						}
					);
				});
			})
		);

		// A literal public IP: fetchWithTimeout validates every URL, and a
		// hostname would need a DNS answer before the fetch even starts.
		const pending = fetchWithTimeout(
			'https://93.184.216.34/stream',
			{ signal: external.signal },
			10_000
		);
		// Let the async validation settle so the request is actually in flight
		// before aborting; otherwise the abort lands before fetch is called.
		await new Promise((resolve) => setTimeout(resolve, 0));
		external.abort();

		await expect(pending).rejects.toThrow('Aborted');
		expect(requestSignal?.aborted).toBe(true);
	});

	it('gives up on a literal address when the headers do not come in time', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				(_url: string, { signal }: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						signal?.addEventListener('abort', () => reject(signal.reason));
					})
			)
		);
		const caller = new AbortController();
		const pending = fetchWithTimeout(
			'https://93.184.216.34/stream',
			{ signal: caller.signal },
			50
		).catch((error: Error) => error.name);
		const later = new Promise((resolve) => setTimeout(() => resolve('still waiting'), 2_000));

		expect(await Promise.race([pending, later])).toBe('AbortError');
	});

	it('rejects an unsafe URL before issuing any request', async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);

		await expect(fetchWithTimeout('http://169.254.169.254/latest/meta-data', {})).rejects.toThrow(
			/Private\/internal IP address/
		);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('fetches a configured private LAN origin with manual redirects', async () => {
		const fetchSpy = vi.fn(async () => new Response('fixture'));
		vi.stubGlobal('fetch', fetchSpy);
		const origin = 'http://192.168.10.10:9696';
		const url = `${origin}/6/download?link=fixture`;

		await expect(
			fetchWithTimeout(url, { trustedPrivateOrigin: origin, redirect: 'follow' })
		).resolves.toBeInstanceOf(Response);

		expect(fetchSpy).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'manual' }));
	});

	it('fetches an RFC1918 literal address when allowPrivateLan is set', async () => {
		const fetchSpy = vi.fn(async () => new Response('fixture'));
		vi.stubGlobal('fetch', fetchSpy);

		await expect(
			fetchWithTimeout('http://192.168.1.50:8080/stream.ts', { allowPrivateLan: true })
		).resolves.toBeInstanceOf(Response);
	});

	it('still rejects a loopback literal address when allowPrivateLan is set', async () => {
		await expect(
			fetchWithTimeout('http://127.0.0.1:8080/stream.ts', { allowPrivateLan: true })
		).rejects.toThrow('Private/internal IP address');
	});

	it('pins hostname fetches through undici fetch, not global fetch', async () => {
		// Regression: passing an npm-undici Agent to Node's global fetch mixes
		// two undici copies with incompatible Dispatcher contracts - every
		// proxied hostname fetch failed at connect with `invalid onRequestStart
		// method`. The Agent and the fetch must come from the same package.
		dnsLookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
		const globalFetch = vi.fn();
		vi.stubGlobal('fetch', globalFetch);

		const undiciFetch = vi.fn(
			async (_url: string, _init?: Record<string, unknown>) => new Response('ok')
		);
		const agentInstances: Array<{ connect: unknown; closed: boolean }> = [];
		vi.doMock('undici', () => ({
			fetch: undiciFetch,
			Agent: class {
				connect: unknown;
				closed = false;
				constructor(options: { connect: unknown }) {
					this.connect = options.connect;
					agentInstances.push(this);
				}
				async close() {
					this.closed = true;
				}
			}
		}));

		try {
			vi.resetModules();
			const { fetchWithTimeout: fetchWithTimeoutFresh } = await import('./ssrf-protection');
			const response = await fetchWithTimeoutFresh('https://public.example/stream', {});

			expect(response.status).toBe(200);
			// Global fetch must be untouched for hostname fetches.
			expect(globalFetch).not.toHaveBeenCalled();
			expect(undiciFetch).toHaveBeenCalledTimes(1);
			expect(undiciFetch.mock.calls[0]?.[1]?.dispatcher).toBeDefined();

			// The pinned lookup returns exactly the validated address, and the
			// agent is released only once the body has been consumed, so sockets
			// do not accumulate but a streamed body is never cut off underneath
			// the caller (issue: closing right after the headers deadlocked
			// large proxied bodies - HLS segments - until the timeout abort).
			const agent = agentInstances[0];
			expect(agent).toBeDefined();
			const lookupResult = (await new Promise((resolve) => {
				(
					agent!.connect as {
						lookup: (
							host: string,
							opts: unknown,
							cb: (err: null, addresses: Array<{ address: string; family: number }>) => void
						) => void;
					}
				).lookup('public.example', {}, (err, addresses) => resolve({ err, addresses }));
			})) as { err: null; addresses: Array<{ address: string; family: number }> };
			expect(lookupResult.err).toBeNull();
			expect(lookupResult.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
			// Headers arrived but the body has not been read yet - the agent must
			// still be alive, or the connection under the body would be destroyed.
			expect(agent!.closed).toBe(false);

			// Consuming the body releases the agent.
			expect(await response.text()).toBe('ok');
			// Let the deferred close (fire-and-forget) run.
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(agent!.closed).toBe(true);
		} finally {
			vi.doUnmock('undici');
			vi.resetModules();
		}
	});

	it('rejects a hostname that rebinds to a private address between lookups', async () => {
		// resolveAndValidateUrl does its own lookup; the pinned lookup below is a
		// second query. A rebinding hostname answers public first and private
		// second - the connection is pinned to the second answer, so it must be
		// validated too.
		dnsLookupMock
			.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
			.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
		const undiciFetch = vi.fn(async () => new Response('should not be called'));
		vi.doMock('undici', () => ({
			fetch: undiciFetch,
			Agent: class {
				async close() {}
				async destroy() {}
			}
		}));

		try {
			vi.resetModules();
			const { fetchWithTimeout: fetchWithTimeoutFresh } = await import('./ssrf-protection');
			await expect(fetchWithTimeoutFresh('https://rebind.example/stream', {})).rejects.toThrow(
				'resolved to private IP'
			);
			expect(undiciFetch).not.toHaveBeenCalled();
		} finally {
			vi.doUnmock('undici');
			vi.resetModules();
		}
	});

	it('destroys the pinned agent when the fetch itself fails', async () => {
		// With no response there is no body to wait for, so nothing else would
		// ever release the agent and its sockets.
		dnsLookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
		const undiciFetch = vi.fn(async () => {
			throw new TypeError('fetch failed');
		});
		const agentInstances: Array<{ destroyed: boolean }> = [];
		vi.doMock('undici', () => ({
			fetch: undiciFetch,
			Agent: class {
				destroyed = false;
				constructor() {
					agentInstances.push(this);
				}
				async close() {}
				async destroy() {
					this.destroyed = true;
				}
			}
		}));

		try {
			vi.resetModules();
			const { fetchWithTimeout: fetchWithTimeoutFresh } = await import('./ssrf-protection');

			await expect(fetchWithTimeoutFresh('https://public.example/stream', {})).rejects.toThrow(
				'fetch failed'
			);
			expect(agentInstances).toHaveLength(1);
			expect(agentInstances[0]!.destroyed).toBe(true);
		} finally {
			vi.doUnmock('undici');
			vi.resetModules();
		}
	});
});

describe('fetchWithTimeout after the headers', () => {
	const PACKET = 'x'.repeat(188);
	/** Far above what a cancel takes, far below undici's own limit for a silent body. */
	const SOON_MS = 2_000;

	let server: Server;
	let origin: string;
	let answer: (response: ServerResponse) => void;
	let connectionClosed: Promise<string>;
	let agents: Array<{ closed: boolean; destroyed: boolean }>;
	let fetchFresh: typeof fetchWithTimeout;

	const soon = <T>(promise: Promise<T>) =>
		Promise.race([
			promise,
			new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), SOON_MS))
		]);

	beforeEach(async () => {
		let reportClosed: (value: string) => void;
		connectionClosed = new Promise((resolve) => (reportClosed = resolve));
		server = createServer((_request, response) => {
			response.on('close', () => reportClosed('closed'));
			answer(response);
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		origin = `http://public.example:${(server.address() as AddressInfo).port}`;

		// The real undici, with only the pinned address led to the server above:
		// what an abort does to a body and to its agent is undici's to decide.
		dnsLookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
		agents = [];
		const undici = await vi.importActual<typeof import('undici')>('undici');
		vi.doMock('undici', () => ({
			fetch: undici.fetch,
			Agent: class extends undici.Agent {
				constructor() {
					super({
						connect: {
							lookup: (_host, _options, callback) =>
								callback(null, [{ address: '127.0.0.1', family: 4 }])
						}
					});
					agents.push(this);
				}
			}
		}));
		vi.resetModules();
		fetchFresh = (await import('./ssrf-protection')).fetchWithTimeout;
	});

	afterEach(async () => {
		vi.doUnmock('undici');
		vi.resetModules();
		dnsLookupMock.mockReset();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});

	it("ends a stalled body when the caller's signal aborts, and closes the agent", async () => {
		answer = (response) => void response.writeHead(200).write(PACKET);
		const caller = new AbortController();
		const response = await fetchFresh(`${origin}/segment.ts`, { signal: caller.signal });
		const reader = response.body!.getReader();
		await reader.read();

		const rest = reader.read().catch((error: Error) => error.name);
		caller.abort();

		expect(await soon(rest)).toBe('AbortError');
		expect(await soon(connectionClosed)).toBe('closed');
		await vi.waitFor(() => expect(agents.map(({ closed }) => closed)).toEqual([true]));
	});

	it("passes on the caller's own reason", async () => {
		answer = (response) => void response.writeHead(200).write(PACKET);
		const caller = new AbortController();
		const response = await fetchFresh(`${origin}/segment.ts`, { signal: caller.signal });

		const text = response.text().catch((error: Error) => error.message);
		caller.abort(new Error('the viewer left'));

		expect(await soon(text)).toBe('the viewer left');
	});

	it('does not count the body into the time limit for the headers', async () => {
		answer = (response) => {
			response.writeHead(200).write(PACKET);
			setTimeout(() => response.end(PACKET), 1_200);
		};
		const caller = new AbortController();
		const response = await fetchFresh(`${origin}/long.ts`, { signal: caller.signal }, 1_000);

		expect(await response.text()).toBe(PACKET + PACKET);
	});

	it('still gives up when the headers do not come in time', async () => {
		answer = () => {};
		const caller = new AbortController();
		const pending = fetchFresh(`${origin}/silent.ts`, { signal: caller.signal }, 50);

		expect(await soon(pending.catch((error: Error) => error.name))).toBe('AbortError');
		await vi.waitFor(() => expect(agents.map(({ destroyed }) => destroyed)).toEqual([true]));
	});

	it('gives up in time for a caller without a signal too', async () => {
		answer = () => {};
		const pending = fetchFresh(`${origin}/silent.ts`, {}, 50);

		expect(await soon(pending.catch((error: Error) => error.name))).toBe('AbortError');
	});

	it('leaves no timer, listener or open agent behind a body that was read', async () => {
		answer = (response) => void response.end(PACKET);
		const setTimer = vi.spyOn(globalThis, 'setTimeout');
		const clearTimer = vi.spyOn(globalThis, 'clearTimeout');
		try {
			const caller = new AbortController();
			const response = await fetchFresh(`${origin}/a.ts`, { signal: caller.signal }, 54_321);
			expect(await response.text()).toBe(PACKET);

			const started = setTimer.mock.calls.findIndex(([, ms]) => ms === 54_321);
			expect(clearTimer).toHaveBeenCalledWith(setTimer.mock.results[started]?.value);
			expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
			await vi.waitFor(() => expect(agents.map(({ closed }) => closed)).toEqual([true]));
		} finally {
			setTimer.mockRestore();
			clearTimer.mockRestore();
		}
	});
});

describe('resolveAndValidateUrl DNS safety', () => {
	beforeEach(() => dnsLookupMock.mockReset());

	it('rejects a hostname when any DNS result is private', async () => {
		dnsLookupMock.mockResolvedValue([
			{ address: '93.184.216.34', family: 4 },
			{ address: '192.168.1.20', family: 4 }
		]);

		await expect(resolveAndValidateUrl('https://mixed.example/stream')).resolves.toMatchObject({
			safe: false,
			reason: expect.stringContaining('192.168.1.20')
		});
		expect(dnsLookupMock).toHaveBeenCalledWith('mixed.example', { all: true, verbatim: true });
	});

	it('preserves safe hostname and literal IP behavior', async () => {
		dnsLookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

		await expect(resolveAndValidateUrl('https://public.example/stream')).resolves.toEqual({
			safe: true
		});
		await expect(resolveAndValidateUrl('https://127.0.0.1/stream')).resolves.toMatchObject({
			safe: false
		});
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);
	});

	it.each(['https://[::1]/stream', 'https://[::ffff:127.0.0.1]/stream'])(
		'rejects private bracketed IPv6 literal %s',
		async (url) => {
			await expect(resolveAndValidateUrl(url)).resolves.toMatchObject({
				safe: false,
				reason: 'Private/internal IP address'
			});
			expect(dnsLookupMock).not.toHaveBeenCalled();
		}
	);
});

/**
 * The old deny-list was a set of prefix regexes, which missed whole ranges:
 * `fc00:` only matched fc00 (not fc01-fcff), `fe80:` only fe80 (not
 * fe90-febf), and the NAT64/6to4/teredo forms were written with dotted
 * decimals that the URL parser never produces.
 */
describe('isPrivateIp range coverage', () => {
	it.each([
		['127.0.0.1', 'IPv4 loopback'],
		['10.1.2.3', 'RFC1918 10/8'],
		['172.16.0.1', 'RFC1918 172.16/12'],
		['172.31.255.254', 'RFC1918 172.16/12 upper'],
		['192.168.1.1', 'RFC1918 192.168/16'],
		['169.254.169.254', 'cloud metadata link-local'],
		['100.64.0.1', 'CGNAT'],
		['0.0.0.0', 'unspecified'],
		['198.18.0.1', 'benchmarking 198.18/15'],
		['198.19.255.254', 'benchmarking upper half'],
		['224.0.0.1', 'multicast'],
		['240.0.0.1', 'reserved'],
		['255.255.255.255', 'broadcast'],
		['192.88.99.1', '6to4 relay anycast'],
		['::1', 'IPv6 loopback'],
		['::', 'IPv6 unspecified'],
		['fc00::1', 'IPv6 unique-local fc00'],
		['fc01::1', 'IPv6 unique-local fc01 (old regex missed this)'],
		['fcff::1', 'IPv6 unique-local fcff (old regex missed this)'],
		['fd12:3456::1', 'IPv6 unique-local fd00/8'],
		['fe80::1', 'IPv6 link-local fe80'],
		['fe90::1', 'IPv6 link-local fe90 (old regex missed this)'],
		['febf::1', 'IPv6 link-local febf (old regex missed this)'],
		['fec0::1', 'IPv6 site-local'],
		['ff02::1', 'IPv6 multicast'],
		['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
		['::ffff:7f00:1', 'IPv4-mapped loopback, hex form'],
		['::ffff:10.0.0.1', 'IPv4-mapped RFC1918'],
		['::ffff:0:127.0.0.1', 'IPv4-translated loopback'],
		['64:ff9b::7f00:1', 'NAT64 to loopback (hex form; old regex missed this)'],
		['64:ff9b::a9fe:a9fe', 'NAT64 to metadata (hex form; old regex missed this)'],
		['2002:7f00:1::', '6to4 to loopback'],
		['2002:a9fe:a9fe::', '6to4 to metadata'],
		['2001::1', 'Teredo'],
		['2001:db8::1', 'documentation prefix'],
		['100::1', 'discard prefix'],
		['not-an-ip', 'unparseable fails closed']
	])('blocks %s (%s)', (ip) => {
		expect(isPrivateIp(ip)).toBe(true);
	});

	it.each([
		['8.8.8.8', 'public DNS'],
		['1.1.1.1', 'public DNS'],
		['93.184.216.34', 'public web'],
		['2606:4700:4700::1111', 'public IPv6'],
		['2001:470::1', 'public 2001::/16 (not Teredo)']
	])('allows %s (%s)', (ip) => {
		expect(isPrivateIp(ip)).toBe(false);
	});
});

describe('resolveAndValidateUrl IPv6 literals', () => {
	beforeEach(() => dnsLookupMock.mockReset());

	it.each([
		'https://[fc01::1]/x',
		'https://[fe90::1]/x',
		'https://[64:ff9b::7f00:1]/x',
		'https://[2002:7f00:1::]/x',
		'https://[2001::1]/x'
	])('rejects %s without a DNS lookup', async (url) => {
		await expect(resolveAndValidateUrl(url)).resolves.toMatchObject({ safe: false });
		expect(dnsLookupMock).not.toHaveBeenCalled();
	});
});

/**
 * A `.strm` target is a URL the instance itself wrote into the file, and on a
 * self-hosted deployment that host is private by design. Callers may declare
 * that exact host as trusted; nothing else may pass, and trust must never
 * excuse a blocked scheme or a different private host.
 */
describe('resolveAndValidateUrl trustedHosts', () => {
	beforeEach(() => dnsLookupMock.mockReset());

	it('rejects a Docker service host that resolves privately when nothing is trusted', async () => {
		dnsLookupMock.mockResolvedValue([{ address: '172.19.0.5', family: 4 }]);

		await expect(
			resolveAndValidateUrl('http://cinephage:3000/api/streaming/session/movie/1')
		).resolves.toMatchObject({
			safe: false,
			reason: "Hostname 'cinephage' resolves to private IP: 172.19.0.5"
		});
	});

	it('allows that host once the caller declares it trusted', async () => {
		dnsLookupMock.mockResolvedValue([{ address: '172.19.0.5', family: 4 }]);

		await expect(
			resolveAndValidateUrl('http://cinephage:3000/api/streaming/session/movie/1', {
				trustedHosts: ['cinephage']
			})
		).resolves.toEqual({ safe: true });
	});

	it('matches a trusted entry that carries a port', async () => {
		dnsLookupMock.mockResolvedValue([{ address: '172.19.0.5', family: 4 }]);

		await expect(
			resolveAndValidateUrl('http://Cinephage:3000/api/streaming/session/movie/1', {
				trustedHosts: ['cinephage:3000']
			})
		).resolves.toEqual({ safe: true });
	});

	it('trusts a private literal address only when it is listed', async () => {
		await expect(resolveAndValidateUrl('http://192.168.1.10:8096/x.m3u8')).resolves.toMatchObject({
			safe: false
		});
		await expect(
			resolveAndValidateUrl('http://192.168.1.10:8096/x.m3u8', { trustedHosts: ['192.168.1.10'] })
		).resolves.toEqual({ safe: true });
		expect(dnsLookupMock).not.toHaveBeenCalled();
	});

	it('does not let trust leak to another private host', async () => {
		dnsLookupMock.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);

		await expect(
			resolveAndValidateUrl('http://metadata.example/latest/meta-data', {
				trustedHosts: ['cinephage']
			})
		).resolves.toMatchObject({ safe: false });
	});

	it('does not let trust excuse an unsupported scheme', async () => {
		await expect(
			resolveAndValidateUrl('file:///etc/passwd', { trustedHosts: ['localhost'] })
		).resolves.toMatchObject({ safe: false });
	});
});

describe('resolveAndValidateUrl allowPrivateLan', () => {
	beforeEach(() => dnsLookupMock.mockReset());

	it('rejects any RFC1918 address by default', async () => {
		await expect(resolveAndValidateUrl('http://192.168.1.50:8080/stream')).resolves.toMatchObject({
			safe: false
		});
		await expect(resolveAndValidateUrl('http://10.0.0.5:8080/stream')).resolves.toMatchObject({
			safe: false
		});
		await expect(resolveAndValidateUrl('http://172.20.0.5:8080/stream')).resolves.toMatchObject({
			safe: false
		});
	});

	it('allows RFC1918 literal addresses when allowPrivateLan is set', async () => {
		await expect(
			resolveAndValidateUrl('http://192.168.1.50:8080/stream', { allowPrivateLan: true })
		).resolves.toEqual({ safe: true });
		await expect(
			resolveAndValidateUrl('http://10.0.0.5:8080/stream', { allowPrivateLan: true })
		).resolves.toEqual({ safe: true });
		await expect(
			resolveAndValidateUrl('http://172.20.0.5:8080/stream', { allowPrivateLan: true })
		).resolves.toEqual({ safe: true });
	});

	it('allows a hostname that resolves to an RFC1918 address when allowPrivateLan is set', async () => {
		dnsLookupMock.mockResolvedValue([{ address: '192.168.1.50', family: 4 }]);

		await expect(
			resolveAndValidateUrl('http://tuner.local:8080/stream', { allowPrivateLan: true })
		).resolves.toEqual({ safe: true });
	});

	it('still blocks loopback even when allowPrivateLan is set', async () => {
		await expect(
			resolveAndValidateUrl('http://127.0.0.1:8080/stream', { allowPrivateLan: true })
		).resolves.toMatchObject({ safe: false });
	});

	it('still blocks link-local/cloud-metadata even when allowPrivateLan is set', async () => {
		await expect(
			resolveAndValidateUrl('http://169.254.169.254/latest/meta-data', { allowPrivateLan: true })
		).resolves.toMatchObject({ safe: false });
	});

	it('still blocks multicast even when allowPrivateLan is set', async () => {
		await expect(
			resolveAndValidateUrl('http://224.0.0.1:8080/stream', { allowPrivateLan: true })
		).resolves.toMatchObject({ safe: false });
	});

	it('still blocks CGNAT even when allowPrivateLan is set', async () => {
		await expect(
			resolveAndValidateUrl('http://100.64.0.5:8080/stream', { allowPrivateLan: true })
		).resolves.toMatchObject({ safe: false });
	});
});
