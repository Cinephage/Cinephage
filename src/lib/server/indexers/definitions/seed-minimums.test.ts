/**
 * What a tracker asks for a release, as Torznab feeds and the Jackett API send
 * it: a ratio, and seconds of seeding.
 */
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FilterEngine } from '../engine/FilterEngine.js';
import { SelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';

async function parse(definitionId: string, content: string) {
	const path = resolve(`data/indexers/definitions/${definitionId}.yaml`);
	const definition = (await new YamlDefinitionLoader(dirname(path)).loadOne(path))!.definition;
	const templates = new TemplateEngine();
	const parser = new ResponseParser(
		definition,
		templates,
		new FilterEngine(),
		new SelectorEngine(templates)
	);
	const result = parser.parse(content, definition.search.paths?.[0], {
		indexerId: 'indexer-1',
		indexerName: 'Indexer',
		protocol: 'torrent',
		baseUrl: 'https://indexer.local/'
	});
	expect(result.errors).toEqual([]);
	expect(result.releases).toHaveLength(1);
	const { minimumRatio, minimumSeedTime } = result.releases[0].torrent ?? {};
	return { minimumRatio, minimumSeedTime };
}

interface Minimums {
	ratio?: number | null;
	seconds?: number | null;
}

const torznab = ({ ratio, seconds }: Minimums) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>Some.Movie.2026.1080p.WEB-DL.x264-GROUP</title>
      <guid>abc123</guid>
      <pubDate>Tue, 15 Sep 2026 00:00:00 +0000</pubDate>
      <enclosure url="https://indexer.local/dl/abc123.torrent" length="2000000000" type="application/x-bittorrent"/>
      <torznab:attr name="seeders" value="42"/>
      ${ratio == null ? '' : `<torznab:attr name="minimumratio" value="${ratio}"/>`}
      ${seconds == null ? '' : `<torznab:attr name="minimumseedtime" value="${seconds}"/>`}
    </item>
  </channel>
</rss>`;

const jackett = ({ ratio, seconds }: Minimums) =>
	JSON.stringify({
		Results: [
			{
				Title: 'Some.Movie.2026.1080p.WEB-DL.x264-GROUP',
				Guid: 'https://indexer.local/abc123',
				Link: 'https://indexer.local/dl/abc123.torrent',
				PublishDate: '2026-09-15T00:00:00',
				Category: [2040],
				Size: 2000000000,
				Seeders: 42,
				Peers: 3,
				MinimumRatio: ratio,
				MinimumSeedTime: seconds
			}
		]
	});

describe.each([
	{ definition: 'torznab', response: torznab },
	{ definition: 'jackett', response: jackett }
])('the seed minimums of a $definition release', ({ definition, response }) => {
	it('are read, the time in minutes', async () => {
		expect(await parse(definition, response({ ratio: 1.5, seconds: 259200 }))).toEqual({
			minimumRatio: 1.5,
			minimumSeedTime: 4320
		});
	});

	it.each([
		{ sent: 'nothing', minimums: {} },
		{ sent: 'null', minimums: { ratio: null, seconds: null } },
		{ sent: 'zero', minimums: { ratio: 0, seconds: 0 } }
	])('are left out when the tracker sends $sent', async ({ minimums }) => {
		expect(await parse(definition, response(minimums))).toEqual({
			minimumRatio: undefined,
			minimumSeedTime: undefined
		});
	});
});
