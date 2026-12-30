import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { clearLookupAnswersForTests } from '#lib/server/http/ssrf-protection.js';
import { yamlDefinitionSchema } from '../schema/yamlDefinition';
import { UnifiedIndexer } from './UnifiedIndexer';

const { dnsLookup, undiciFetch, browserFetch } = vi.hoisted(() => ({
	dnsLookup: vi.fn(),
	undiciFetch: vi.fn<(url: string, options: RequestInit) => Promise<Response>>(),
	browserFetch: vi.fn()
}));

vi.mock('node:dns', () => ({ promises: { lookup: dnsLookup } }));
vi.mock('undici', async (importOriginal) => ({
	...(await importOriginal<typeof import('undici')>()),
	fetch: undiciFetch
}));
vi.mock('#lib/server/captcha/CaptchaSolver.js', () => ({
	getCaptchaSolver: () => ({ fetch: browserFetch })
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({ initialize: vi.fn() })
}));

const SITE = 'https://tracker.example';

function createIndexer(definitionId = 'fixture', baseUrl = `${SITE}/`): UnifiedIndexer {
	const definition = yamlDefinitionSchema.parse({
		id: definitionId,
		name: 'Fixture',
		protocol: 'usenet',
		links: [baseUrl],
		caps: {},
		search: {}
	});
	const record = {
		id: crypto.randomUUID(),
		name: 'Fixture',
		definitionId,
		baseUrl,
		enabled: true,
		alternateUrls: null,
		priority: 25
	} as unknown as IndexerRecord;
	const indexer = new UnifiedIndexer({ record, definition, settings: {} });
	(indexer as unknown as { cookies: Record<string, string> }).cookies = { session: 'SECRET' };
	return indexer;
}

const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const cookiesSent = () =>
	undiciFetch.mock.calls.map(([, { headers }]) => (headers as Record<string, string>).Cookie);

/** Most trackers serve their files from the very address in the settings. */
describe("a download from the indexer's own site", () => {
	beforeEach(() => {
		clearLookupAnswersForTests();
		dnsLookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
		undiciFetch.mockReset();
		browserFetch.mockReset().mockResolvedValue({ success: true, data: Buffer.from('NZB') });
	});

	it.each([403, 503])('is taken through the browser when it answers %i', async (status) => {
		undiciFetch.mockResolvedValue(new Response('', { status }));

		expect(await createIndexer().downloadTorrent(`${SITE}/dl/1`)).toMatchObject({
			success: true,
			data: Buffer.from('NZB')
		});
		const [{ url, cookies }] = browserFetch.mock.calls[0];
		expect(url).toBe(`${SITE}/dl/1`);
		expect(cookies).toMatchObject([{ name: 'session', value: 'SECRET' }]);
	});

	it.each([
		{ where: 'the local network', address: '192.168.1.5' },
		{ where: 'an address the browser could reach by surprise', address: '169.254.169.254' }
	])('is not when the site is on $where', async ({ address }) => {
		undiciFetch.mockResolvedValue(new Response('', { status: 403 }));
		dnsLookup.mockResolvedValue([
			{ address: '93.184.216.34', family: 4 },
			{ address, family: 4 }
		]);

		expect(await createIndexer().downloadTorrent(`${SITE}/dl/1`)).toMatchObject({
			success: false,
			error: expect.stringContaining('403')
		});
		expect(browserFetch).not.toHaveBeenCalled();
	});

	it('is not when it goes through Prowlarr, which has no challenge to solve', async () => {
		undiciFetch.mockResolvedValue(new Response('', { status: 403 }));

		await createIndexer('prowlarr', `${SITE}/6`).downloadTorrent(`${SITE}/6/download?link=x`);

		expect(undiciFetch).toHaveBeenCalledTimes(1);
		expect(browserFetch).not.toHaveBeenCalled();
	});

	it('keeps the session on a redirect within the site, and drops it outside', async () => {
		undiciFetch
			.mockResolvedValueOnce(redirect('/file/1'))
			.mockResolvedValueOnce(redirect('https://cdn.example/1'))
			.mockResolvedValueOnce(new Response('NZB'));

		expect(await createIndexer().downloadTorrent(`${SITE}/dl/1`)).toMatchObject({ success: true });
		expect(cookiesSent()).toEqual(['session=SECRET', 'session=SECRET', undefined]);
	});
});
