import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NEWZNAB_CATEGORIES } from '../categories/newznabCategories.js';
import { FilterEngine } from '../engine/FilterEngine.js';
import { SelectorEngine } from '../engine/SelectorEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { SearchOrchestrator } from '../search/SearchOrchestrator.js';
import type { ReleaseResult, SearchCriteria } from '../types';

type DefinitionId = 'newznab' | 'usenet-crawler' | 'torznab' | 'c411' | 'tr4ker';
type SearchType = 'movie' | 'tv' | 'music' | 'book';

const DEFINITIONS: DefinitionId[] = ['newznab', 'usenet-crawler', 'torznab'];
const SEARCH_TYPES: SearchType[] = ['movie', 'tv', 'music', 'book'];

/** How a feed writes one category, in the element the definition reads. */
function categoryElement(id: DefinitionId, category: number | string): string {
	if (id === 'torznab') return `<category>${category}</category>`;
	const prefix = id === 'c411' || id === 'tr4ker' ? 'torznab' : 'newznab';
	return `<${prefix}:attr name="category" value="${category}"/>`;
}

/** One item per category list, parsed with the shipped definition. */
async function parseItems(
	id: DefinitionId,
	categoryLists: (number | string)[][],
	extra = ''
): Promise<ReleaseResult[]> {
	const path = resolve(`data/indexers/definitions/${id}.yaml`);
	const definition = (await new YamlDefinitionLoader(dirname(path)).loadOne(path))!.definition;
	const templateEngine = new TemplateEngine();
	templateEngine.setConfigWithDefaults({}, definition.settings ?? []);
	const filterEngine = new FilterEngine();
	const selectorEngine = new SelectorEngine(templateEngine, filterEngine);
	const parser = new ResponseParser(definition, templateEngine, filterEngine, selectorEngine);

	const items = categoryLists.map(
		(categories, index) => `<item>
<title>Some.Release.${index}</title>
<guid>https://indexer.test/${index}</guid>
<link>https://indexer.test/${index}</link>
<pubDate>Tue, 15 Sep 2026 00:00:00 +0000</pubDate>
<enclosure url="https://indexer.test/${index}" length="2000000000" type="application/x-nzb"/>
${categories.map((category) => categoryElement(id, category)).join('\n')}
${extra}
</item>`
	);
	const result = parser.parse(
		`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/" xmlns:torznab="http://torznab.com/schemas/2015/feed">
<channel>${items.join('\n')}</channel></rss>`,
		definition.search.paths?.[0],
		{
			indexerId: 'test',
			indexerName: 'Test',
			protocol: definition.protocol ?? 'torrent',
			baseUrl: 'https://indexer.test/'
		}
	);
	expect(result.errors).toEqual([]);
	expect(result.releases).toHaveLength(categoryLists.length);
	return result.releases;
}

/** Titles of the releases the category filter of a search keeps. */
function keptTitles(releases: ReleaseResult[], searchType: SearchType, isAdult = false): string[] {
	const orchestrator = new SearchOrchestrator() as unknown as {
		filterByCategoryMatch(
			releases: ReleaseResult[],
			searchType: SearchType,
			criteria: SearchCriteria
		): ReleaseResult[];
	};
	return orchestrator
		.filterByCategoryMatch(releases, searchType, { searchType, isAdult } as SearchCriteria)
		.map((release) => release.title);
}

describe.each(DEFINITIONS)('categories of a %s item', (id) => {
	it.each([
		['parent, then sub-category', [5000, 5040], [5000, 5040]],
		['sub-category, then parent', [5040, 5000], [5040, 5000]],
		['the same id twice', [5000, 5040, 5000], [5000, 5040]],
		["the server's own ids beside a type", [5000, 105000, 5040, 105040], [5000, 5040]],
		["one of the server's own ids first", [105040, 5040, 105000, 5000], [5040, 5000]],
		['Other beside a type', [5000, 5040, 8000], [5000, 5040]],
		['Other first', [8010, 6000], [6000]],
		['ids the standard does not define beside a type', [5000, 0, 900, 60040, -1], [5000]],
		['the first and the last id of a type', [999, 1000, 7999, 8000], [1000, 7999]],
		['a list in one element', ['5000, 5040,105040'], [5000, 5040]]
	])('keeps the ids that name a type: %s', async (_case, listed, expected) => {
		const [release] = await parseItems(id, [listed]);

		expect(release.categories).toEqual(expected);
	});

	it.each([
		["only the server's own ids", [105000, 105040], [105000]],
		["an own id of the server's, then an unusable one", [105040, 0], [105040]],
		['only Other', [8000, 8010], [8000]],
		['a single id', [2040], [2040]],
		["a single id of the server's own", [105040], [105040]],
		['text, then text that starts with a digit', ['TV', '1080p'], []],
		['no category', [], []]
	])('reads the first one when none can be added: %s', async (_case, listed, expected) => {
		const [release] = await parseItems(id, [listed]);

		expect(release.categories).toEqual(expected);
	});
});

describe('categories of definitions with a mapping of their own', () => {
	it('maps every category of a C411 item', async () => {
		const [several, ownFirst] = await parseItems('c411', [
			[2000, 2030, 102030],
			[105000, 5000]
		]);

		// The definition files 2030 under Movies/Foreign.
		expect(several.categories).toEqual([2000, 2010]);
		expect(ownFirst.categories).toEqual([5000]);
	});

	it('maps every category of a TR4KER item', async () => {
		// The definition files 1010 (Xbox) under Console/Xbox.
		const [tv, console] = await parseItems('tr4ker', [
			[5000, 5040, 105040],
			[1000, 1010]
		]);

		expect(tv.categories).toEqual([5000, 5040]);
		expect(console.categories).toEqual([1000, 1040]);
	});
});

describe('category filter of a search with all categories of an item', () => {
	// Other is no type: every search accepts it.
	const pairs = NEWZNAB_CATEGORIES.filter(
		(category) => category.parentId && category.parentId !== 8000
	).map((category): [number, number] => [category.parentId!, category.id]);
	const own = (category: number) => category + 100000;

	it.each<[string, (parent: number, sub: number) => number[]]>([
		['parent, sub-category', (parent, sub) => [parent, sub]],
		['sub-category, parent', (parent, sub) => [sub, parent]],
		[
			"parent, sub-category, the server's own ids",
			(parent, sub) => [parent, own(parent), sub, own(sub)]
		],
		[
			"sub-category, parent, the server's own ids",
			(parent, sub) => [sub, own(sub), parent, own(parent)]
		],
		['parent, sub-category, Other', (parent, sub) => [parent, sub, 8000]]
	])('decides as it does for the first category alone: %s', async (_case, list) => {
		const lists = pairs.map(([parent, sub]) => list(parent, sub));
		const all = await parseItems('newznab', lists);
		const firstOnly = all.map((release, index) => ({
			...release,
			categories: [lists[index][0]]
		}));

		for (const searchType of SEARCH_TYPES) {
			for (const isAdult of [false, true]) {
				expect(keptTitles(all, searchType, isAdult)).toEqual(
					keptTitles(firstOnly, searchType, isAdult)
				);
			}
		}
	});

	it('accepts an item listed under two types for both of them', async () => {
		const releases = await parseItems('newznab', [
			[2040, 5070],
			[6000, 2000]
		]);

		expect(keptTitles(releases, 'movie')).toEqual(['Some.Release.0', 'Some.Release.1']);
		expect(keptTitles(releases, 'tv')).toEqual(['Some.Release.0']);
		expect(keptTitles(releases, 'music')).toEqual([]);
	});

	it.each([
		["one of the server's own ids", [105040, 5040]],
		['Other', [8000, 5040]],
		['text', ['TV &gt; HD', 5040]]
	])('judges an item by its type when the first category is %s', async (_case, listed) => {
		const releases = await parseItems('torznab', [listed]);

		expect(keptTitles(releases, 'tv')).toEqual(['Some.Release.0']);
		expect(keptTitles(releases, 'movie')).toEqual([]);
	});

	it('does not accept an XXX item for every search because it is also listed under Other', async () => {
		const releases = await parseItems('newznab', [[6000, 8010]]);

		for (const searchType of SEARCH_TYPES) {
			expect(keptTitles(releases, searchType)).toEqual([]);
		}
	});

	it("still accepts an item with only the server's own ids for every search", async () => {
		const releases = await parseItems('newznab', [[105000, 105040]]);

		for (const searchType of SEARCH_TYPES) {
			expect(keptTitles(releases, searchType)).toEqual(['Some.Release.0']);
		}
	});
});

describe('fields other than the category', () => {
	it('still return their first value', async () => {
		const [release] = await parseItems(
			'newznab',
			[[2000, 2040]],
			`<newznab:attr name="grabs" value="7"/><newznab:attr name="grabs" value="9"/>
<newznab:attr name="tvdbid" value="11"/><newznab:attr name="tvdbid" value="12"/>`
		);

		expect(release.grabs).toBe(7);
		expect(release.tvdbId).toBe(11);
	});
});
