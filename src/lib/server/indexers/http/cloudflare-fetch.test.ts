import { beforeEach, describe, expect, it, vi } from 'vitest';

const solverFetch = vi.fn();
const solverAvailable = vi.fn(() => true);

vi.mock('node:dns', () => ({
	promises: { lookup: async () => [{ address: '93.184.216.34', family: 4 }] }
}));
vi.mock('undici', async (importOriginal) => ({
	...(await importOriginal<typeof import('undici')>()),
	fetch: (url: string, init?: RequestInit) => globalThis.fetch(url, init)
}));

vi.mock('#lib/server/captcha/index.js', () => ({
	getCaptchaSolver: () => ({ isAvailable: solverAvailable, fetch: solverFetch }),
	captchaSolverSettingsService: { isEnabled: () => true }
}));

vi.mock('#lib/logging/index.js', () => {
	const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
	return { logger, createChildLogger: () => logger };
});

const { cloudflareFetch } = await import('./cloudflare-fetch.js');

const CHALLENGE_BODY =
	'<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>' +
	'<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">' +
	'<script>window._cf_chl_opt={};</script></head><body>Checking your browser</body></html>';

function protectFetchWith(body: string, status: number) {
	vi.stubGlobal(
		'fetch',
		vi.fn().mockResolvedValue({
			status,
			headers: new Headers(),
			url: 'https://rutracker.org/forum/viewtopic.php?t=1',
			arrayBuffer: async () => Buffer.from(body, 'utf-8')
		})
	);
}

describe('cloudflareFetch', () => {
	beforeEach(() => {
		vi.unstubAllGlobals();
		solverFetch.mockReset();
		solverAvailable.mockReturnValue(true);
	});

	it('carries the session cookies into the browser that takes over', async () => {
		// The plain fetch holds the tracker session; the browser starts with an
		// empty jar and is answered as an anonymous visitor, so a details page
		// comes back as a login stub and every selector misses (#663).
		protectFetchWith(CHALLENGE_BODY, 403);
		solverFetch.mockResolvedValue({
			success: true,
			status: 200,
			body: '<html>topic</html>',
			headers: {},
			cookies: [],
			userAgent: 'ua',
			url: 'https://rutracker.org/forum/viewtopic.php?t=1',
			timeMs: 10
		});

		await cloudflareFetch('https://rutracker.org/forum/viewtopic.php?t=1', {
			ownUrls: ['https://rutracker.org/'],
			headers: { Cookie: 'bb_session=abc123; bb_guid=def456', Referer: 'https://rutracker.org/' }
		});

		expect(solverFetch).toHaveBeenCalledTimes(1);
		const passedCookies = solverFetch.mock.calls[0][0].cookies;
		expect(passedCookies).toHaveLength(2);
		expect(passedCookies).toMatchObject([
			{ name: 'bb_session', value: 'abc123', domain: 'rutracker.org', path: '/' },
			{ name: 'bb_guid', value: 'def456', domain: 'rutracker.org', path: '/' }
		]);
	});

	it('does not launch a browser for a page that is not challenged', async () => {
		protectFetchWith('<html><body>plain page</body></html>', 200);

		const result = await cloudflareFetch('https://example.test/page', {
			ownUrls: ['https://example.test/'],
			headers: { Cookie: 'a=1' }
		});

		expect(solverFetch).not.toHaveBeenCalled();
		expect(result.status).toBe(200);
		expect(result.usedBrowser).toBe(false);
	});
	it('returns raw bytes when a binary fetch is challenged', async () => {
		// A `.torrent` is not a document: decoding it as text mangles it, and the
		// browser fetch has to be asked for the payload as bytes (#663).
		const bytes = Buffer.from('d8:announce23:http://bt4.t-ru.org/ann', 'latin1');
		protectFetchWith(CHALLENGE_BODY, 403);
		solverFetch.mockResolvedValue({
			success: true,
			status: 200,
			body: '',
			data: bytes,
			headers: {},
			cookies: [],
			userAgent: 'ua',
			url: 'https://rutracker.org/forum/dl.php?t=1',
			timeMs: 10
		});

		const result = await cloudflareFetch('https://rutracker.org/forum/dl.php?t=1', {
			ownUrls: ['https://rutracker.org/'],
			headers: { Referer: 'https://rutracker.org/forum/viewtopic.php?t=1' },
			binary: true
		});

		expect(solverFetch.mock.calls[0][0]).toMatchObject({
			binary: true,
			referer: 'https://rutracker.org/forum/viewtopic.php?t=1'
		});
		expect(result.usedBrowser).toBe(true);
		expect(result.data).toEqual(bytes);
	});

	it('returns raw bytes on the plain path without launching a browser', async () => {
		const bytes = 'd8:announce23:http://bt4.t-ru.org/ann';
		protectFetchWith(bytes, 200);

		const result = await cloudflareFetch('https://rutracker.org/forum/dl.php?t=1', {
			ownUrls: ['https://rutracker.org/'],
			headers: { Referer: 'https://rutracker.org/' },
			binary: true
		});

		expect(solverFetch).not.toHaveBeenCalled();
		expect(result.usedBrowser).toBe(false);
		expect(result.data?.toString('latin1')).toBe(bytes);
	});

	const account = { Cookie: 'uid=1', Authorization: 'Bearer KEY', Accept: '*/*' };

	/** One answer per address; anything else is not expected to be asked for. */
	function network(routes: Record<string, Response>) {
		const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
			if (!routes[url]) throw new Error(`unexpected request to ${url}`);
			return routes[url];
		});
		vi.stubGlobal('fetch', fetchMock);
		return fetchMock;
	}
	const redirect = (location: string, status = 302) =>
		new Response(null, { status, headers: { location } });

	it.each(['http://127.0.0.1:8080/', 'http://169.254.169.254/latest/', 'http://localhost/'])(
		'does not follow a redirect to %s',
		async (target) => {
			const fetchMock = network({ 'https://tracker.example/t/1': redirect(target) });

			await expect(
				cloudflareFetch('https://tracker.example/t/1', { ownUrls: ['https://tracker.example/'] })
			).rejects.toThrow();

			expect(fetchMock).toHaveBeenCalledTimes(1);
		}
	);

	it('keeps the account on the way to a subdomain and drops it for another host', async () => {
		const fetchMock = network({
			'https://tracker.example/t/1': redirect('https://dl.tracker.example/1'),
			'https://dl.tracker.example/1': redirect('https://cdn.example/1'),
			'https://cdn.example/1': new Response('page')
		});

		const result = await cloudflareFetch('https://tracker.example/t/1', {
			headers: account,
			ownUrls: ['https://www.tracker.example/']
		});

		expect(result).toMatchObject({ body: 'page', url: 'https://cdn.example/1' });
		expect(fetchMock.mock.calls.map(([, init]) => init?.headers)).toEqual([
			account,
			account,
			{ Accept: '*/*' }
		]);
	});

	it('does not give the browser the cookies for another host', async () => {
		protectFetchWith(CHALLENGE_BODY, 403);
		solverFetch.mockResolvedValue({ success: false, error: 'stop here' });

		await cloudflareFetch('https://other.example/1', {
			headers: { ...account, Referer: 'https://tracker.example/t/1?key=KEY' },
			ownUrls: ['https://tracker.example/']
		});

		expect(solverFetch.mock.calls[0][0]).toMatchObject({
			cookies: [],
			referer: 'https://tracker.example/'
		});
	});

	it.each([
		[302, 'GET', undefined],
		[307, 'POST', 'action=2']
	])('sends a form again after a %i as %s', async (status, method, body) => {
		const fetchMock = network({
			'https://tracker.example/form': redirect('/done', status),
			'https://tracker.example/done': new Response('ok')
		});

		await cloudflareFetch('https://tracker.example/form', {
			method: 'POST',
			body: 'action=2',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			ownUrls: ['https://tracker.example/']
		});

		expect(fetchMock.mock.calls[1][1]).toMatchObject({ method });
		expect(fetchMock.mock.calls[1][1]?.body).toBe(body);
	});
});
