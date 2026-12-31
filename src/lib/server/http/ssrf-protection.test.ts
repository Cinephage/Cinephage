import { getEventListeners, once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type LookupFunction, type Socket } from 'node:net';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dnsLookupMock = vi.hoisted(() => vi.fn());

vi.mock('node:dns', () => ({
	promises: { lookup: dnsLookupMock }
}));

import {
	clearLookupAnswersForTests,
	fetchWithTimeout,
	isPrivateIp,
	resolveAndValidateUrl,
	type UrlValidationOptions
} from './ssrf-protection';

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
				).lookup('public.example', { all: true }, (err, addresses) => resolve({ err, addresses }));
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

describe('fetchWithTimeout lookups', () => {
	const PUBLIC = { address: '93.184.216.34', family: 4 };
	const OTHER_PUBLIC = { address: '93.184.216.35', family: 4 };
	const LOOPBACK = { address: '127.0.0.1', family: 4 };
	const LIFETIME_MS = 30_000;

	type PinnedLookup = (
		host: string,
		options: { all: boolean },
		callback: (error: null, found: string | Array<{ address: string; family: number }>) => void
	) => void;

	const undiciFetch = vi.fn(async (_url: string) => new Response('ok'));
	/** The addresses that each agent may connect to. */
	let pinned: string[][];
	/** How long each may try one of several addresses. */
	let attemptTimeouts: Array<number | undefined>;
	/** What each gets that asks for a single one. */
	let single: string[];
	let http: typeof import('./ssrf-protection');

	const get = async (url: string, options: Parameters<typeof fetchWithTimeout>[1] = {}) =>
		(await http.fetchWithTimeout(url, options)).text();

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ['performance'] });
		dnsLookupMock.mockReset().mockResolvedValue([PUBLIC]);
		undiciFetch.mockReset().mockImplementation(async () => new Response('ok'));
		pinned = [];
		single = [];
		attemptTimeouts = [];
		vi.doMock('undici', () => ({
			fetch: undiciFetch,
			Agent: class {
				constructor({
					connect
				}: {
					connect: { lookup: PinnedLookup; autoSelectFamilyAttemptTimeout?: number };
				}) {
					attemptTimeouts.push(connect.autoSelectFamilyAttemptTimeout);
					connect.lookup('ignored', { all: true }, (_error, found) => {
						if (typeof found !== 'string') pinned.push(found.map(({ address }) => address));
					});
					connect.lookup('ignored', { all: false }, (_error, found) => {
						if (typeof found === 'string') single.push(found);
					});
				}
				async close() {}
				async destroy() {}
			}
		}));
		vi.resetModules();
		http = await import('./ssrf-protection');
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.doUnmock('undici');
		vi.resetModules();
		dnsLookupMock.mockReset();
	});

	it('asks once for a host that is fetched again and again', async () => {
		for (let second = 0; second < 30; second++) {
			await get(`https://public.example/${second}.ts`);
			vi.advanceTimersByTime(999);
		}

		expect(undiciFetch).toHaveBeenCalledTimes(30);
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);
	});

	it('asks again when the answer has expired, however often it was used', async () => {
		await get('https://public.example/1.ts');
		vi.advanceTimersByTime(LIFETIME_MS - 1);
		await get('https://public.example/2.ts');
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(1);
		await get('https://public.example/3.ts');
		expect(dnsLookupMock).toHaveBeenCalledTimes(2);
	});

	it('shares one lookup between requests that start together', async () => {
		await Promise.all([1, 2, 3, 4, 5].map((n) => get(`https://public.example/${n}.ts`)));

		expect(undiciFetch).toHaveBeenCalledTimes(5);
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);
	});

	it('remembers a limited number of hosts and drops the oldest first', async () => {
		for (let host = 0; host <= 256; host++) await get(`https://host-${host}.example/`);
		dnsLookupMock.mockClear();

		await get('https://host-1.example/');
		await get('https://host-256.example/');
		expect(dnsLookupMock).not.toHaveBeenCalled();
		await get('https://host-0.example/');
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);
	});

	it('counts a host that was asked for again as a new one', async () => {
		await get('https://renewed.example/');
		await get('https://old.example/');
		vi.advanceTimersByTime(LIFETIME_MS);
		await get('https://renewed.example/');
		for (let host = 0; host < 255; host++) await get(`https://host-${host}.example/`);
		dnsLookupMock.mockClear();

		await get('https://renewed.example/');

		expect(dnsLookupMock).not.toHaveBeenCalled();
	});

	it('keeps a newer answer when an old lookup fails late', async () => {
		let fail: (error: Error) => void = () => {};
		dnsLookupMock.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
		const old = get('https://public.example/1.ts');
		vi.advanceTimersByTime(LIFETIME_MS);
		await get('https://public.example/2.ts');
		fail(new Error('ETIMEOUT'));
		await expect(old).rejects.toThrow('ETIMEOUT');

		await get('https://public.example/3.ts');

		expect(dnsLookupMock).toHaveBeenCalledTimes(2);
	});

	it.each([
		['failed', () => dnsLookupMock.mockRejectedValueOnce(new Error('EAI_AGAIN'))],
		['found nothing', () => dnsLookupMock.mockResolvedValueOnce([])]
	])('does not remember a lookup that %s', async (_what, failOnce) => {
		failOnce();
		await expect(get('https://public.example/')).rejects.toBeInstanceOf(http.UnsafeUrlError);
		expect(undiciFetch).not.toHaveBeenCalled();

		await expect(get('https://public.example/')).resolves.toBe('ok');
	});

	it('asks again after a request that got no response', async () => {
		await get('https://public.example/1.ts');
		undiciFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
		await expect(get('https://public.example/2.ts')).rejects.toThrow('fetch failed');
		dnsLookupMock.mockResolvedValue([OTHER_PUBLIC]);

		await get('https://public.example/3.ts');

		expect(pinned).toEqual([['93.184.216.34'], ['93.184.216.34'], ['93.184.216.35']]);
	});

	it('forgets only the host of a request that got no response', async () => {
		await get('https://public.example/1.ts');
		undiciFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
		await expect(get('https://broken.example/')).rejects.toThrow('fetch failed');
		dnsLookupMock.mockClear();

		await get('https://public.example/2.ts');

		expect(dnsLookupMock).not.toHaveBeenCalled();
	});

	it('counts the time from the question, not from a late answer', async () => {
		let answer: (addresses: unknown) => void = () => {};
		dnsLookupMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
		const first = get('https://public.example/1.ts');
		vi.advanceTimersByTime(LIFETIME_MS - 1);
		answer([PUBLIC]);
		await first;
		await get('https://public.example/2.ts');
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(1);
		await get('https://public.example/3.ts');
		expect(dnsLookupMock).toHaveBeenCalledTimes(2);
	});

	it('connects to the addresses that were checked, whatever a second lookup would say', async () => {
		dnsLookupMock.mockResolvedValueOnce([PUBLIC]).mockResolvedValue([LOOPBACK]);

		await get('https://rebind.example/1.ts');
		await get('https://rebind.example/2.ts');

		expect(pinned).toEqual([['93.184.216.34'], ['93.184.216.34']]);
	});

	it('rejects a hostname that rebinds to a private address once its answer expired', async () => {
		dnsLookupMock.mockResolvedValueOnce([PUBLIC]).mockResolvedValue([LOOPBACK]);
		await get('https://rebind.example/1.ts');
		vi.advanceTimersByTime(LIFETIME_MS);

		await expect(get('https://rebind.example/2.ts')).rejects.toThrow('resolves to private IP');
		await expect(get('https://rebind.example/3.ts')).rejects.toThrow('resolves to private IP');
		expect(undiciFetch).toHaveBeenCalledTimes(1);
	});

	it('rejects a hostname when any of its addresses is private', async () => {
		dnsLookupMock.mockResolvedValue([PUBLIC, LOOPBACK]);

		await expect(get('https://mixed.example/')).rejects.toThrow('resolves to private IP');
		expect(undiciFetch).not.toHaveBeenCalled();
	});

	it('hands over all addresses in the order of the resolver', async () => {
		dnsLookupMock.mockResolvedValue([OTHER_PUBLIC, { address: '2a00::1', family: 6 }, PUBLIC]);

		await get('https://many.example/');

		expect(pinned).toEqual([['93.184.216.35', '2a00::1', '93.184.216.34']]);
		expect(single).toEqual(['93.184.216.35']);
	});

	it('gives a lost packet the time to be sent again before the next address', async () => {
		await get('https://public.example/');

		expect(attemptTimeouts).toEqual([1_500]);
	});

	it('leaves out what is off limits even for a trusted origin', async () => {
		const trusted = { trustedPrivateOrigin: 'http://tuner.example' };
		dnsLookupMock.mockResolvedValueOnce([
			LOOPBACK,
			{ address: '169.254.169.254', family: 4 },
			{ address: 'fe80::1', family: 6 },
			PUBLIC,
			OTHER_PUBLIC
		]);
		await get('http://tuner.example/', trusted);
		expect(pinned).toEqual([['93.184.216.34', '93.184.216.35']]);
		expect(single).toEqual(['93.184.216.34']);

		vi.advanceTimersByTime(LIFETIME_MS);
		dnsLookupMock.mockResolvedValueOnce([LOOPBACK]);
		await expect(get('http://tuner.example/', trusted)).rejects.toThrow('resolved to private IP');
		expect(undiciFetch).toHaveBeenCalledTimes(1);
	});

	it('judges an answer again after a request for a trusted origin', async () => {
		dnsLookupMock.mockResolvedValue([LOOPBACK, PUBLIC]);
		const url = 'http://tuner.example/';

		await expect(get(url, { trustedPrivateOrigin: 'http://tuner.example' })).resolves.toBe('ok');
		await expect(get(url)).rejects.toThrow('resolves to private IP');

		expect(undiciFetch).toHaveBeenCalledTimes(1);
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);
	});

	it('shares the answer with a check for a pinned fetch only', async () => {
		const url = 'https://public.example/1.ts';
		await http.resolveAndValidateUrl(url, { pinnedFetch: true });
		await get(url);
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);

		// Something else connects after this one, with a lookup of its own.
		dnsLookupMock.mockResolvedValue([LOOPBACK]);
		await expect(http.resolveAndValidateUrl(url)).resolves.toMatchObject({ safe: false });
	});
});

describe('fetchWithTimeout connecting to one of several addresses', () => {
	let server: Server;
	let port: number;
	let fetchFresh: typeof fetchWithTimeout;
	/** What the helper is told by Node's connect; `false` asks for a single address. */
	let autoSelectFamily: boolean;

	/** Leads the public addresses to this machine. The server listens on 127.0.0.1 only. */
	const LOCAL: Record<string, string> = {
		'2a00::1': '::1',
		'93.184.216.34': '127.0.0.1',
		'93.184.216.35': '127.0.0.2'
	};

	beforeEach(async () => {
		server = createServer((_request, response) => void response.end('ok'));
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		port = (server.address() as AddressInfo).port;
		const undici = await vi.importActual<typeof import('undici')>('undici');
		vi.doMock('undici', () => ({
			fetch: undici.fetch,
			Agent: class extends undici.Agent {
				constructor(options: { connect: { lookup: LookupFunction } }) {
					const lookup: LookupFunction = (host, lookupOptions, callback) =>
						options.connect.lookup(host, lookupOptions, (error, found, family) =>
							Array.isArray(found)
								? callback(
										error,
										found.map((one) => ({ ...one, address: LOCAL[one.address]! }))
									)
								: callback(error, LOCAL[found]!, family)
						);
					super({ connect: { ...options.connect, lookup, autoSelectFamily } });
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

	it('goes on to the next address when the first cannot be reached', async () => {
		autoSelectFamily = true;
		dnsLookupMock.mockResolvedValue([
			{ address: '2a00::1', family: 6 },
			{ address: '93.184.216.34', family: 4 }
		]);

		const response = await fetchFresh(`http://two.example:${port}/`, {});

		expect(await response.text()).toBe('ok');
	});

	it('gives a single address when it is asked for one', async () => {
		autoSelectFamily = false;
		dnsLookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

		const response = await fetchFresh(`http://one.example:${port}/`, {});

		expect(await response.text()).toBe('ok');
	});

	// Linux drops the first packet of a connection when the queue of the server is
	// full, and the client sends it again after one second. A thread that does not
	// take connections until it is told to stands for a server far away.
	describe.runIf(process.platform === 'linux')('that loses the first packet', () => {
		let worker: Worker;
		let fillers: Socket[];
		let gate: Int32Array;

		const open = () => {
			Atomics.store(gate, 0, 1);
			Atomics.notify(gate, 0);
		};

		async function listenWithFullQueue(host: string, onPort: number): Promise<number> {
			gate = new Int32Array(new SharedArrayBuffer(4));
			worker = new Worker(
				`const { parentPort, workerData } = require('node:worker_threads');
				const server = require('node:http').createServer((_request, response) => response.end('slow'));
				server.listen({ host: workerData.host, port: workerData.port, backlog: 1 }, () => {
					parentPort.postMessage(server.address().port);
					Atomics.wait(workerData.gate, 0, 0);
				});`,
				{ eval: true, workerData: { host, port: onPort, gate } }
			);
			const [listening] = (await once(worker, 'message')) as [number];
			fillers = Array.from({ length: 4 }, () => connect(listening, host).on('error', () => {}));
			await new Promise((resolve) => setTimeout(resolve, 100));
			return listening;
		}

		afterEach(async () => {
			for (const socket of fillers) socket.destroy();
			open();
			await worker.terminate();
		});

		it('waits for it when the next address is of no use', async ({ skip }) => {
			autoSelectFamily = true;
			const slowPort = await listenWithFullQueue('127.0.0.1', 0);
			dnsLookupMock.mockResolvedValue([
				{ address: '93.184.216.34', family: 4 },
				{ address: '2a00::1', family: 6 }
			]);
			const started = performance.now();

			const pending = fetchFresh(`http://two.example:${slowPort}/`, {});
			setTimeout(open, 200);

			expect(await (await pending).text()).toBe('slow');
			if (performance.now() - started < 600) skip('No packet was lost, so this showed nothing');
		});

		it('goes on to the next address when it stays silent', async () => {
			autoSelectFamily = true;
			await listenWithFullQueue('127.0.0.2', port);
			dnsLookupMock.mockResolvedValue([
				{ address: '93.184.216.35', family: 4 },
				{ address: '93.184.216.34', family: 4 }
			]);
			const started = performance.now();

			const response = await fetchFresh(`http://two.example:${port}/`, {});

			expect(await response.text()).toBe('ok');
			const elapsed = performance.now() - started;
			expect(elapsed).toBeGreaterThan(1_200);
			expect(elapsed).toBeLessThan(5_000);
		});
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

		// The remembered answer is judged again for a request that is not allowed this.
		clearLookupAnswersForTests();
		dnsLookupMock.mockClear();
		const check = (options: UrlValidationOptions) =>
			resolveAndValidateUrl('http://tuner.local:8080/stream', { ...options, pinnedFetch: true });
		await expect(check({ allowPrivateLan: true })).resolves.toEqual({ safe: true });
		await expect(check({})).resolves.toMatchObject({ safe: false });
		await expect(check({ allowPrivateLan: true })).resolves.toEqual({ safe: true });
		expect(dnsLookupMock).toHaveBeenCalledTimes(1);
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
