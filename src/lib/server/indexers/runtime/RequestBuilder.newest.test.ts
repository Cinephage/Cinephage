/** The request for the newest releases, built from the shipped definitions. */

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader';
import { createTemplateEngine } from '../engine/TemplateEngine';
import { createFilterEngine } from '../engine/FilterEngine';
import { MOVIE_CATEGORIES, TV_CATEGORIES, type SearchCriteria } from '../types';
import { RequestBuilder } from './RequestBuilder';

const newest: SearchCriteria = { searchType: 'basic', query: '', newest: true, limit: 100 };
const FILMS_AND_TV = [...MOVIE_CATEGORIES, ...TV_CATEGORIES];

async function createBuilder(definitionId: string): Promise<RequestBuilder> {
	const loaded = await new YamlDefinitionLoader(resolve('data/indexers/definitions')).loadOne(
		resolve(`data/indexers/definitions/${definitionId}.yaml`)
	);
	const templates = createTemplateEngine();
	templates.setConfigWithDefaults({ apikey: 'secret-key' }, loaded!.definition.settings ?? []);
	const builder = new RequestBuilder(loaded!.definition, templates, createFilterEngine());
	builder.setBaseUrl('https://indexer.example.test/api');
	return builder;
}

function parameters(url: string): Record<string, string> {
	return Object.fromEntries(new URL(url).searchParams);
}

describe('RequestBuilder newest releases', () => {
	it.each([
		['newznab', { extended: '1' }],
		['torznab', {}]
	])('asks a %s server without a search term', async (definitionId, extra) => {
		const builder = await createBuilder(definitionId);

		const requests = builder.buildSearchRequests(newest);

		expect(requests).toHaveLength(1);
		expect(parameters(requests[0].url)).toEqual({
			t: 'search',
			cat: FILMS_AND_TV.join(','),
			apikey: 'secret-key',
			limit: '100',
			offset: '0',
			...extra
		});
		// The caller pages by itself.
		expect(requests[0].paging).toBeUndefined();
	});

	it('asks for the requested page', async () => {
		const builder = await createBuilder('newznab');
		builder.setLimitOverride(500);

		const [request] = builder.buildSearchRequests({ ...newest, offset: 200 });

		expect(parameters(request.url)).toMatchObject({ limit: '100', offset: '200' });
	});

	it('adds the film and TV categories only the server has', async () => {
		const builder = await createBuilder('newznab');
		builder.setServerCategories([2145, 3110, 5140, 7020]);

		const [request] = builder.buildSearchRequests(newest);

		expect(parameters(request.url).cat).toBe([...FILMS_AND_TV, 2145, 5140].join(','));
	});

	it('keeps to the film and TV part of a category restriction', async () => {
		const builder = await createBuilder('newznab');

		const [request] = builder.buildSearchRequests({ ...newest, categories: [2040, 3010, 8010] });

		expect(parameters(request.url).cat).toBe('2040');
		expect(builder.buildSearchRequests({ ...newest, categories: [3010] })).toEqual([]);
	});

	it('builds nothing for a definition that does not declare it', async () => {
		expect((await createBuilder('prowlarr')).buildSearchRequests(newest)).toEqual([]);
		// A definition with the search term in the path would send an empty search.
		expect((await createBuilder('thepiratebay')).buildSearchRequests(newest)).toEqual([]);
	});

	it('still builds nothing for an empty search', async () => {
		const builder = await createBuilder('newznab');

		expect(builder.buildSearchRequests({ searchType: 'basic', query: '' })).toEqual([]);
		expect(builder.buildSearchRequests({ searchType: 'movie' })).toEqual([]);
		expect(builder.buildSearchRequests({ searchType: 'tv' })).toEqual([]);
	});

	it('does not ask for the extended answer in a search by title', async () => {
		const builder = await createBuilder('newznab');

		const [request] = builder.buildSearchRequests({ searchType: 'basic', query: 'The Example' });

		expect(parameters(request.url)).toEqual({
			t: 'search',
			q: 'The Example',
			apikey: 'secret-key',
			limit: '100'
		});
	});
});
