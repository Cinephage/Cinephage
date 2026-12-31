/**
 * The newest releases of a native Newznab indexer, from the request to the parsed
 * releases, with the shipped definition.
 */

import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { YamlDefinition } from '../schema/yamlDefinition';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader';
import { YamlIndexerFactory } from '../loader/YamlIndexerFactory';
import type { IndexerConfig } from '../types';
import { SearchOrchestrator } from './SearchOrchestrator';

const { httpGet, manager } = vi.hoisted(() => ({
	httpGet: vi.fn(),
	manager: { getIndexer: vi.fn(), getDefinition: vi.fn() }
}));

vi.mock('../http/IndexerHttp', async (importOriginal) => ({
	...(await importOriginal<typeof import('../http/IndexerHttp')>()),
	createIndexerHttp: () => ({
		get: httpGet,
		setCookies: vi.fn(),
		parseAndStoreCookies: vi.fn()
	})
}));
vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({
		initialize: vi.fn(),
		getStatusSync: () => ({ isEnabled: true, priority: 25 }),
		canUse: () => true,
		recordSuccess: vi.fn(),
		recordFailure: vi.fn()
	})
}));
// Where the features of the definition are looked up
vi.mock('../IndexerManager.js', () => ({ getIndexerManager: async () => manager }));

const CAPS = `<caps><limits default="100" max="100"/><searching>
<search available="yes" supportedParams="q"/></searching>
<categories><category id="2000" name="Movies"><subcat id="2040" name="HD"/></category>
<category id="3000" name="Audio"/><category id="5000" name="TV"><subcat id="5040" name="HD"/></category></categories></caps>`;

function item(title: string, category: number, attributes: string): string {
	return `<item><title>${title}</title><guid>guid-of-${title}</guid>
<link>https://newznab.example.test/getnzb/${title}.nzb</link>
<pubDate>Mon, 06 Oct 2025 12:00:00 +0000</pubDate>
<newznab:attr name="category" value="${category}"/>${attributes}</item>`;
}

it.each(['newznab', 'usenet-crawler'])(
	'%s: asks a Newznab server for its newest releases and reads the answer',
	async (definitionId) => {
		const movie = 'The.Example.2020.1080p.WEB-DL-GRP';
		const episode = 'My.Show.S01E05.1080p.WEB-DL-GRP';
		const requests: URLSearchParams[] = [];
		httpGet.mockImplementation(async (url: string) => {
			const params = new URL(url).searchParams;
			if (params.get('t') !== 'caps') requests.push(params);
			// Newznab servers name the IDs only in the extended answer.
			const extended = params.get('extended') === '1';
			const attribute = (name: string, value: string) =>
				extended ? `<newznab:attr name="${name}" value="${value}"/>` : '';
			return {
				body:
					params.get('t') === 'caps'
						? CAPS
						: `<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
${item(movie, 2040, attribute('imdb', '1234567'))}<item><guid>guid-without-a-title</guid></item>
${item(episode, 5040, attribute('tvdbid', '123456'))}</channel></rss>`,
				status: 200,
				headers: new Headers({ 'content-type': 'text/xml' }),
				url: ''
			};
		});
		const loader = new YamlDefinitionLoader(resolve('data/indexers/definitions'));
		await loader.loadOne(resolve(`data/indexers/definitions/${definitionId}.yaml`));
		const id = crypto.randomUUID();
		const config = {
			id,
			name: 'Test server',
			definitionId,
			protocol: 'usenet',
			baseUrl: `https://${id}.test/api`,
			alternateUrls: [],
			enabled: true,
			priority: 25,
			enableAutomaticSearch: true,
			enableInteractiveSearch: true,
			settings: { apikey: 'secret-key' }
		} as unknown as IndexerConfig;
		const indexer = await new YamlIndexerFactory(loader).createIndexer(config);
		manager.getIndexer.mockResolvedValue(config);
		manager.getDefinition.mockImplementation((definitionId: string): YamlDefinition | undefined =>
			loader.get(definitionId)
		);

		const [page] = await new SearchOrchestrator().fetchNewestReleases([indexer]);

		expect(requests).toHaveLength(1);
		const { cat, ...params } = Object.fromEntries(requests[0]);
		expect(params).toMatchObject({ t: 'search', limit: '100', offset: '0' });
		expect(params).not.toHaveProperty('q');
		expect(cat.split(',')).toEqual(expect.arrayContaining(['2040', '5040']));
		expect(cat).not.toContain('3000');
		expect(page.error).toBeUndefined();
		// The entry without a title cannot be read, and counts.
		expect(page.entries).toBe(3);
		expect(page.results).toMatchObject([
			{ guid: `guid-of-${movie}`, title: movie, imdbId: 'tt1234567', categories: [2040] },
			{ guid: `guid-of-${episode}`, title: episode, tvdbId: 123456, categories: [5040] }
		]);
	}
);
