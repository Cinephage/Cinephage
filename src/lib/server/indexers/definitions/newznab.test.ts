/**
 * Newznab definition tests: the requests the shipped definition builds.
 */

import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFilterEngine } from '../engine/FilterEngine.js';
import { createTemplateEngine } from '../engine/TemplateEngine.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { RequestBuilder } from '../runtime/RequestBuilder.js';
import { createIdOnlyCriteria, type SearchCriteria } from '../types/search.js';

const definitionPath = resolve('data/indexers/definitions/newznab.yaml');

async function buildRequests(criteria: SearchCriteria): Promise<URLSearchParams[]> {
	const loader = new YamlDefinitionLoader(dirname(definitionPath));
	const result = await loader.loadOne(definitionPath);
	expect(result).not.toBeNull();
	const definition = result!.definition;

	const templateEngine = createTemplateEngine();
	templateEngine.setConfigWithDefaults({ apikey: 'secret-key' }, definition.settings ?? []);
	const builder = new RequestBuilder(definition, templateEngine, createFilterEngine());
	builder.setBaseUrl('https://newznab.example.test');
	return builder.buildSearchRequests(criteria).map((request) => new URL(request.url).searchParams);
}

describe('Newznab definition: ID searches', () => {
	const movie: SearchCriteria = {
		searchType: 'movie',
		query: 'The Example',
		year: 2020,
		imdbId: 'tt1234567',
		tmdbId: 42
	};
	const episode: SearchCriteria = {
		searchType: 'tv',
		query: 'My Show',
		tvdbId: 123456,
		season: 1,
		episode: 5
	};

	it('sends the movie IDs without q', async () => {
		const [params, ...rest] = await buildRequests(createIdOnlyCriteria(movie));

		expect(rest).toHaveLength(0);
		expect(params.get('t')).toBe('movie');
		expect(params.get('imdbid')).toBe('1234567');
		expect(params.get('tmdbid')).toBe('42');
		expect(params.get('extended')).toBe('1');
		expect(params.has('q')).toBe(false);
	});

	it('sends tvdbid, season and ep without the episode token in q', async () => {
		const [params, ...rest] = await buildRequests(createIdOnlyCriteria(episode));

		expect(rest).toHaveLength(0);
		expect(params.get('t')).toBe('tvsearch');
		expect(params.get('tvdbid')).toBe('123456');
		expect(params.get('season')).toBe('1');
		expect(params.get('ep')).toBe('5');
		expect(params.get('extended')).toBe('1');
		expect(params.has('q')).toBe(false);
	});

	it('sends a season search without the season token in q', async () => {
		const [params] = await buildRequests(
			createIdOnlyCriteria({ ...episode, episode: undefined } as SearchCriteria)
		);

		expect(params.get('season')).toBe('1');
		expect(params.has('ep')).toBe(false);
		expect(params.has('q')).toBe(false);
	});

	it('sends season 0 for specials', async () => {
		const [params] = await buildRequests(
			createIdOnlyCriteria({ ...episode, season: 0 } as SearchCriteria)
		);

		expect(params.get('season')).toBe('0');
		expect(params.get('ep')).toBe('5');
		expect(params.has('q')).toBe(false);
	});

	it('keeps q for title searches', async () => {
		const [movieParams] = await buildRequests({
			searchType: 'movie',
			query: 'The Example',
			year: 2020
		});
		const [tvParams] = await buildRequests({
			searchType: 'tv',
			query: 'My Show',
			season: 1,
			episode: 5
		});

		expect(movieParams.has('extended')).toBe(false);
		expect(tvParams.has('extended')).toBe(false);
		expect(movieParams.get('q')).toBe('The Example 2020');
		expect(tvParams.get('q')).toBe('My Show S01E05');
	});

	it('keeps q for a title that reads like a boolean', async () => {
		const [params] = await buildRequests({ searchType: 'movie', query: 'False', year: 2020 });

		expect(params.get('q')).toBe('False 2020');
	});
});
