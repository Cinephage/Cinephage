/**
 * TorrentLeech definition tests (issue #762).
 *
 * The bundled definition is a port of Prowlarr's: categories and freeleech are
 * conditional blocks without an else, the IMDBID block has one, and title /
 * details / download are built from other extracted fields. These tests pin
 * the behaviour the tracker depends on so a regression shows up offline.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FilterEngine } from '../engine/FilterEngine.js';
import { SelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';

const definitionPath = resolve('data/indexers/definitions/torrentleech.yaml');

async function loadDefinition() {
	const loader = new YamlDefinitionLoader(dirname(definitionPath));
	const result = await loader.loadOne(definitionPath);
	expect(result).not.toBeNull();
	return result!.definition;
}

const context = {
	indexerId: 'torrentleech',
	indexerName: 'TorrentLeech',
	protocol: 'torrent' as const,
	baseUrl: 'https://www.torrentleech.org/'
};

function firstSearchPath(definition: Awaited<ReturnType<typeof loadDefinition>>): string {
	const path = definition.search.paths?.[0]?.path;
	if (!path) throw new Error('torrentleech definition has no search path');
	return path;
}

function buildParser(definition: Awaited<ReturnType<typeof loadDefinition>>) {
	const templateEngine = new TemplateEngine();
	const filterEngine = new FilterEngine();
	const selectorEngine = new SelectorEngine(templateEngine, filterEngine);
	return new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);
}

describe('torrentleech definition', () => {
	it('expands the search path with categories, keywords and the default sort', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults(
			{ username: 'user', password: 'pass' },
			definition.settings ?? []
		);
		templateEngine.setQuery({ searchType: 'movie', query: 'dune' });
		templateEngine.setCategories(['8', '9']);

		expect(templateEngine.expand(firstSearchPath(definition))).toBe(
			'torrents/browse/list/categories/8,9/exact/1/query/dune/orderby/added/order/desc'
		);
	});

	it('expands the search path without categories', async () => {
		const definition = await loadDefinition();
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults(
			{ username: 'user', password: 'pass' },
			definition.settings ?? []
		);
		templateEngine.setQuery({ searchType: 'movie', query: 'dune' });
		templateEngine.setCategories([]);

		expect(templateEngine.expand(firstSearchPath(definition))).toBe(
			'torrents/browse/list/exact/1/query/dune/orderby/added/order/desc'
		);
	});

	it('parses torrentList rows into releases with real titles and URLs', async () => {
		const definition = await loadDefinition();
		const parser = buildParser(definition);

		const result = parser.parse(
			JSON.stringify({
				numFound: 2,
				torrentList: [
					{
						fid: 777777,
						name: '[REQ] Some.Show.S01E01.720p.HDTV.x264-GROUP',
						filename: 'torrent-file-name',
						categoryID: 32,
						imdbID: '',
						seeders: 10,
						leechers: 2,
						completed: 55,
						addedTimestamp: '2026-08-01 12:30:00',
						size: 1073741824,
						download_multiplier: 0
					},
					{
						fid: 777778,
						name: '',
						filename: 'other-file-name',
						categoryID: 8,
						imdbID: '',
						seeders: 1,
						leechers: 0,
						completed: 0,
						addedTimestamp: '2026-08-02 09:00:00',
						size: 536870912,
						download_multiplier: '*'
					}
				]
			}),
			undefined,
			context
		);

		expect(result.errors).toEqual([]);
		expect(result.releases).toHaveLength(2);

		const [first, second] = result.releases;
		expect(first.title).toBe('Some.Show.S01E01.720p.HDTV.x264-GROUP');
		expect(first.commentsUrl).toBe('https://www.torrentleech.org/torrent/777777');
		expect(first.downloadUrl).toBe(
			'https://www.torrentleech.org/download/777777/torrent-file-name'
		);
		expect(first.torrent?.downloadFactor).toBe(0);

		// Missing name keeps the literal fallback - "not" must not become .True.
		expect(second.title).toBe('TorrentLeech did not provide a title');
		expect(second.downloadUrl).toBe('https://www.torrentleech.org/download/777778/other-file-name');
		expect(second.torrent?.downloadFactor).toBe(1);
	});
});
