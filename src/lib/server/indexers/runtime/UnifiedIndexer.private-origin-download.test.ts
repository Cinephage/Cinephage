import { beforeEach, describe, expect, it, vi } from 'vitest';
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

// NZBHydra2 (and Jackett, and any other self-hosted Newznab/Torznab indexer)
// is routinely configured with a Docker-network hostname that resolves
// privately - the admin typed this exact origin into the indexer's settings,
// so it should be trusted the same way a Prowlarr download link is.
const origin = 'http://nzbhydra2:5076';
const downloadUrl = `${origin}/getnzb/fixture.nzb`;
const definition = yamlDefinitionSchema.parse({
	id: 'newznab',
	name: 'NZBHydra2',
	protocol: 'usenet',
	links: [origin],
	caps: {},
	search: {}
});

function createIndexer(
	configuredUrl = origin,
	settings: Record<string, string> = {},
	indexerDefinition = definition
): UnifiedIndexer {
	const record: IndexerRecord = {
		id: crypto.randomUUID(),
		name: 'NZBHydra2',
		definitionId: 'newznab',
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
	return new UnifiedIndexer({ record, definition: indexerDefinition, settings });
}

describe('Self-hosted (non-Prowlarr) indexer private-origin download policy', () => {
	beforeEach(() => {
		clearLookupAnswersForTests();
		undiciFetch.mockReset();
		dnsLookup.mockReset().mockResolvedValue([{ address: '172.19.0.14', family: 4 }]);
	});

	it('fetches a download from the indexer own configured origin, even at a private address', async () => {
		undiciFetch.mockResolvedValueOnce(new Response('fixture NZB'));

		const result = await createIndexer().downloadTorrent(downloadUrl);

		expect(result).toMatchObject({ success: true, data: Buffer.from('fixture NZB') });
		expect(undiciFetch).toHaveBeenCalledWith(
			downloadUrl,
			expect.objectContaining({ method: 'GET', redirect: 'manual' })
		);
	});

	it.each(['100.101.102.103', 'fd12:3456::5', '127.0.1.1'])(
		'fetches a download from the configured origin at %s',
		async (address) => {
			clearLookupAnswersForTests();
			dnsLookup.mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }]);
			undiciFetch.mockResolvedValueOnce(new Response('fixture NZB'));

			expect(await createIndexer().downloadTorrent(downloadUrl)).toMatchObject({ success: true });
		}
	);

	it('reads the page of a release on the configured origin to find its file', async () => {
		undiciFetch.mockImplementation(async (url) =>
			url.endsWith('/details/1')
				? new Response('<a class="dl" href="/file.torrent">get</a>')
				: new Response('d8:announce3:url4:infod4:name1:aee')
		);
		const withPage = yamlDefinitionSchema.parse({
			...definition,
			protocol: 'torrent',
			download: { selectors: [{ selector: 'a.dl', attribute: 'href' }] }
		});

		await createIndexer(origin, {}, withPage).downloadTorrent(`${origin}/details/1`);

		expect(undiciFetch.mock.calls.slice(0, 2).map(([url]) => url)).toEqual([
			`${origin}/details/1`,
			`${origin}/file.torrent`
		]);
	});

	it('never writes the indexer key into a link it is given', async () => {
		undiciFetch.mockResolvedValue(new Response('fixture NZB'));
		const indexer = createIndexer(origin, { apikey: 'SECRET' });

		await indexer.downloadTorrent(`${origin}/getnzb/fixture.nzb?x=[REDACTED]`);

		expect(undiciFetch).toHaveBeenCalled();
		expect(String(undiciFetch.mock.calls[0][0])).not.toContain('SECRET');
	});

	it('does not trust a different origin even when it also resolves privately', async () => {
		const result = await createIndexer().downloadTorrent(
			'http://other-private-host/getnzb/fixture.nzb'
		);

		expect(result).toMatchObject({ success: false });
		expect(undiciFetch).not.toHaveBeenCalled();
	});

	it('does not trust a redirect away from the configured origin under the private policy', async () => {
		undiciFetch.mockResolvedValueOnce(
			new Response(null, {
				status: 302,
				headers: { location: 'http://other-private-host/getnzb/fixture.nzb' }
			})
		);

		const result = await createIndexer().downloadTorrent(downloadUrl);

		expect(result).toMatchObject({ success: false, error: expect.stringContaining('private IP') });
		expect(undiciFetch).toHaveBeenCalledTimes(1);
	});
});
