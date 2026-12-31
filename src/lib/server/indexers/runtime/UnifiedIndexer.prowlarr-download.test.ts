import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { yamlDefinitionSchema } from '../schema/yamlDefinition';
import { clearLookupAnswersForTests } from '#lib/server/http/ssrf-protection.js';
import { UnifiedIndexer } from './UnifiedIndexer';

const { dnsLookup, undiciFetch } = vi.hoisted(() => ({
	dnsLookup: vi.fn(),
	undiciFetch: vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
}));

vi.mock('node:dns', () => ({ promises: { lookup: dnsLookup } }));
vi.mock('undici', async (importOriginal) => ({
	...(await importOriginal<typeof import('undici')>()),
	fetch: undiciFetch
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({ initialize: vi.fn() })
}));

const origin = 'http://prowlarr.test:9696';
const baseUrl = `${origin}/prowlarr/6`;
const downloadPath = '/prowlarr/6/download?link=fixture&apikey=fixture-key';
const downloadUrl = `${origin}${downloadPath}`;
const publicDownloadUrl = 'https://indexer.test/release.nzb';
const definition = yamlDefinitionSchema.parse({
	id: 'prowlarr',
	name: 'Prowlarr',
	protocol: 'usenet',
	links: [baseUrl],
	caps: {},
	search: {}
});

function createIndexer(configuredUrl = baseUrl, aggregate = false): UnifiedIndexer {
	const record: IndexerRecord = {
		id: crypto.randomUUID(),
		name: 'Prowlarr',
		definitionId: 'prowlarr',
		baseUrl: configuredUrl,
		isBuiltIn: false,
		enabled: true,
		upstreamEnabled: null,
		orphaned: false,
		alternateUrls: null,
		priority: 25,
		enableAutomaticSearch: true,
		enableInteractiveSearch: true,
		enableReleaseFeed: true,
		settings: null,
		protocolSettings: null,
		cachedCategories: null,
		additionalCategories: null,
		rateLimitPerMinute: null,
		dailyRequestLimit: null,
		dailyGrabLimit: null,
		createdAt: null,
		updatedAt: null
	};
	return new UnifiedIndexer({ record, definition, settings: { aggregate } });
}

describe('Prowlarr download URL policy', () => {
	beforeEach(() => {
		clearLookupAnswersForTests();
		undiciFetch.mockReset();
		dnsLookup
			.mockReset()
			.mockImplementation(async (host: string) => [
				{ address: host === 'indexer.test' ? '93.184.216.34' : '172.19.0.20', family: 4 }
			]);
	});

	it.each([
		{ configuredUrl: baseUrl, aggregate: false },
		{ configuredUrl: `${origin}/prowlarr/`, aggregate: true }
	])('fetches a download through $configuredUrl', async ({ configuredUrl, aggregate }) => {
		undiciFetch.mockResolvedValueOnce(new Response('fixture NZB'));

		const result = await createIndexer(configuredUrl, aggregate).downloadTorrent(downloadUrl);

		expect(result).toMatchObject({ success: true, data: Buffer.from('fixture NZB') });
		expect(undiciFetch).toHaveBeenCalledWith(
			downloadUrl,
			expect.objectContaining({ method: 'GET', redirect: 'manual' })
		);
	});

	it('follows a public redirect without forwarding Prowlarr request headers', async () => {
		undiciFetch
			.mockResolvedValueOnce(
				new Response(null, {
					status: 302,
					headers: { location: publicDownloadUrl }
				})
			)
			.mockResolvedValueOnce(new Response('fixture NZB'));

		const result = await createIndexer().downloadTorrent(downloadUrl);

		expect(result).toMatchObject({ success: true });
		expect(undiciFetch).toHaveBeenNthCalledWith(
			2,
			publicDownloadUrl,
			expect.objectContaining({
				headers: { Accept: 'application/x-bittorrent, application/x-nzb, */*' }
			})
		);
	});

	it.each([
		`https://prowlarr.test:9696${downloadPath}`,
		`http://prowlarr.test:9797${downloadPath}`,
		`http://other.test:9696${downloadPath}`,
		`${origin}/other/6/download?link=fixture`,
		`${origin}/prowlarr/9/download?link=fixture`,
		`${baseUrl}/api?link=fixture`,
		`${baseUrl}/download`
	])('keeps the default URL policy for %s', async (url) => {
		const result = await createIndexer().downloadTorrent(url);

		expect(result).toMatchObject({ success: false });
		expect(undiciFetch).not.toHaveBeenCalled();
	});

	it('checks a redirect back to the private origin under the default URL policy', async () => {
		undiciFetch.mockResolvedValueOnce(
			new Response(null, {
				status: 302,
				headers: { location: downloadUrl }
			})
		);

		const result = await createIndexer().downloadTorrent(downloadUrl);

		expect(result).toMatchObject({ success: false, error: expect.stringContaining('private IP') });
		expect(undiciFetch).toHaveBeenCalledTimes(1);
	});

	it.each(['127.0.0.1', '169.254.6.8'])(
		'rejects reserved address %s even for the configured Prowlarr origin',
		async (address) => {
			dnsLookup.mockResolvedValue([{ address, family: 4 }]);

			const result = await createIndexer().downloadTorrent(downloadUrl);

			expect(result).toMatchObject({ success: false });
			expect(undiciFetch).not.toHaveBeenCalled();
		}
	);
});

describe('downloads from an indexer on this machine', () => {
	const plainFetch = vi.fn<(url: string) => Promise<Response>>();
	const link = 'download?link=fixture&apikey=fixture-key';

	beforeEach(() => {
		undiciFetch.mockReset();
		plainFetch.mockReset().mockImplementation(async () => new Response('fixture NZB'));
		vi.stubGlobal('fetch', plainFetch);
	});
	afterEach(() => vi.unstubAllGlobals());

	it.each(['http://localhost:9696', 'http://127.0.0.1:9696', 'http://[::1]:9696'])(
		'are fetched from %s',
		async (local) => {
			const result = await createIndexer(`${local}/6`).downloadTorrent(`${local}/6/${link}`);

			expect(result).toMatchObject({ success: true, data: Buffer.from('fixture NZB') });
		}
	);

	it.each([
		`http://127.0.0.1:8080/6/${link}`,
		`http://localhost:9696/6/${link}`,
		`http://127.0.0.1:9696/9/${link}`,
		'http://127.0.0.1:9696/6/api?link=fixture'
	])('are not fetched from %s, which is not the configured address', async (url) => {
		const result = await createIndexer('http://127.0.0.1:9696/6').downloadTorrent(url);

		expect(result).toMatchObject({ success: false });
		expect(plainFetch).not.toHaveBeenCalled();
	});

	it('are not fetched for an indexer that is elsewhere', async () => {
		const result = await createIndexer().downloadTorrent(`http://127.0.0.1:9696/6/${link}`);

		expect(result).toMatchObject({ success: false });
		expect(plainFetch).not.toHaveBeenCalled();
	});

	it('do not follow a redirect to another service of this machine', async () => {
		plainFetch.mockResolvedValueOnce(
			new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } })
		);

		const result = await createIndexer('http://127.0.0.1:9696/6').downloadTorrent(
			`http://127.0.0.1:9696/6/${link}`
		);

		expect(result).toMatchObject({ success: false, error: 'Private/internal IP address' });
		expect(plainFetch).toHaveBeenCalledTimes(1);
	});
});
