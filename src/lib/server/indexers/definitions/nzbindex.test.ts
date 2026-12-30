/**
 * NZBIndex lists posts, not releases: the release name has to be read from the
 * subject of a post, and posts that are missing parts have to be left out.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFilterEngine } from '../engine/FilterEngine.js';
import { createSelectorEngine } from '../engine/SelectorEngine.js';
import { createTemplateEngine } from '../engine/TemplateEngine.js';
import { RequestBuilder } from '../runtime/RequestBuilder.js';
import { ResponseParser } from '../runtime/ResponseParser.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import type { SearchCriteria } from '../types/search.js';

const definitionPath = resolve('data/indexers/definitions/nzbindex.yaml');
const BASE_URL = 'https://nzbindex.com/';

async function loadDefinition() {
	const result = await new YamlDefinitionLoader(dirname(definitionPath)).loadOne(definitionPath);
	expect(result).not.toBeNull();
	return result!.definition;
}

async function buildRequests(
	criteria: SearchCriteria,
	settings: Record<string, string> = {}
): Promise<URL[]> {
	const definition = await loadDefinition();
	const templateEngine = createTemplateEngine();
	templateEngine.setConfigWithDefaults(settings, definition.settings ?? []);
	const builder = new RequestBuilder(definition, templateEngine, createFilterEngine());
	builder.setBaseUrl(BASE_URL);
	return builder.buildSearchRequests(criteria).map((request) => new URL(request.url));
}

const row = (name: string, values: Record<string, unknown> = {}) => ({
	id: 'fd0bd4ed-36dc-328b-9835-b05a42c012d1',
	name,
	poster: 'poster@example.com',
	posted: 1774297530,
	size: 8424391244,
	fileCount: 6,
	complete: true,
	groups: ['alt.binaries.test'],
	...values
});

async function parse(...content: ReturnType<typeof row>[]) {
	return parseWith({}, ...content);
}

async function parseWith(settings: Record<string, string>, ...content: ReturnType<typeof row>[]) {
	const definition = await loadDefinition();
	const templateEngine = createTemplateEngine();
	templateEngine.setConfigWithDefaults(settings, definition.settings ?? []);
	templateEngine.setSiteLink(BASE_URL);
	const filterEngine = createFilterEngine();
	const parser = new ResponseParser(
		definition,
		templateEngine,
		filterEngine,
		createSelectorEngine(templateEngine, filterEngine)
	);
	const body = JSON.stringify({
		data: { content, page: { size: 100, number: 0, totalElements: content.length } },
		error: false,
		errorMessage: ''
	});
	const result = parser.parse(body, definition.search.paths?.[0], {
		indexerId: 'nzbindex-test',
		indexerName: 'NZBIndex Test',
		protocol: 'usenet',
		baseUrl: BASE_URL
	});
	expect(result.errors).toEqual([]);
	return result.releases;
}

describe('NZBIndex definition', () => {
	it('loads as a public usenet indexer that searches by title only', async () => {
		const definition = await loadDefinition();
		expect(definition).toMatchObject({ protocol: 'usenet', type: 'public' });
		expect(definition.caps.modes).toMatchObject({ 'movie-search': ['q'], 'tv-search': ['q'] });
	});

	it.each([
		[{ searchType: 'movie', query: 'Some Movie', year: 2020 }, 'Some Movie 2020'],
		[{ searchType: 'tv', query: 'Some Show', season: 1, episode: 5 }, 'Some Show S01E05']
	] as [SearchCriteria, string][])('asks for %o', async (criteria, query) => {
		const [url, ...others] = await buildRequests(criteria);
		expect(others).toEqual([]);
		expect(url.origin + url.pathname).toBe('https://nzbindex.com/api/search');
		expect(Object.fromEntries(url.searchParams)).toEqual({ q: query, max: '100' });
	});

	it('sends an API key with searches and downloads when one is set', async () => {
		const settings = { apikey: 'abc123' };
		const [url] = await buildRequests({ searchType: 'basic', query: 'Some Movie' }, settings);
		expect(url.searchParams.get('key')).toBe('abc123');

		const [release] = await parseWith(settings, row('"Some.Movie.2020.1080p-GRP.mkv"'));
		expect(release.downloadUrl).toBe(
			'https://nzbindex.com/api/download/fd0bd4ed-36dc-328b-9835-b05a42c012d1.nzb?key=abc123'
		);
	});

	it.each([
		['"Some.Show.S01E01.1080p.WEB-DL.H.264.mkv" yEnc', 'Some.Show.S01E01.1080p.WEB-DL.H.264'],
		['"Some.Movie.2020.BluRay.H.265.part01.rar"', 'Some.Movie.2020.BluRay.H.265'],
		['Some.Movie.2020.1080p-GRP.A1.7z yEnc', 'Some.Movie.2020.1080p-GRP.A1'],
		['Some.Movie.2020.1080p-GRP.mkv yEnc (1/50)', 'Some.Movie.2020.1080p-GRP'],
		['"Some.Movie.2020.1080p-GRP.mkv.001"', 'Some.Movie.2020.1080p-GRP'],
		['"Some.Movie.2020.1080p-GRP.rev" yEnc', 'Some.Movie.2020.1080p-GRP']
	])('cleans %s', async (name, title) => {
		const [release] = await parse(row(name));
		expect(release.title).toBe(title);
	});

	it.each([
		'[1/7] - "Some.Movie.2020.1080p.WEB-DL.x264-GROUP.par2" yEnc  5384',
		'[2/7] - "Some.Movie.2020.1080p.WEB-DL.x264-GROUP.vol007+06.PAR2" yEnc (1/9)',
		'(03/31) "Some.Movie.2020.1080p.WEB-DL.x264-GROUP.part01.rar" - 7,1 GB - yEnc',
		'"Some.Movie.2020.1080p.WEB-DL.x264-GROUP.7z.001" yEnc',
		'"Some.Movie.2020.1080p.WEB-DL.x264-GROUP.r15"',
		'Some.Movie.2020.1080p.WEB-DL.x264-GROUP.mkv',
		'"Some.Movie.2020.1080p.WEB-DL.x264-GROUP" yEnc'
	])('reads the release name from %s', async (name) => {
		const [release] = await parse(row(name));
		expect(release.title).toBe('Some.Movie.2020.1080p.WEB-DL.x264-GROUP');
	});

	it('reads the other details of a post', async () => {
		const [release] = await parse(row('[1/7] - "Some.Movie.2020.1080p.WEB-DL-GROUP.par2" yEnc'));
		expect(release).toMatchObject({
			guid: 'https://nzbindex.com/collection/fd0bd4ed-36dc-328b-9835-b05a42c012d1',
			downloadUrl: 'https://nzbindex.com/api/download/fd0bd4ed-36dc-328b-9835-b05a42c012d1.nzb',
			size: 8424391244,
			protocol: 'usenet',
			// None: the category filter of the search lets such a release through.
			categories: []
		});
		expect(release.publishDate?.toISOString()).toBe('2026-03-23T20:25:30.000Z');
	});

	it('leaves out posts with missing parts', async () => {
		const releases = await parse(
			row('"Broken.Movie.2020.1080p.WEB-DL-GROUP.mkv"', { complete: false }),
			row('"Some.Movie.2020.1080p.WEB-DL-GROUP.mkv"')
		);
		expect(releases.map((release) => release.title)).toEqual([
			'Some.Movie.2020.1080p.WEB-DL-GROUP'
		]);
	});
});
