import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { UnifiedIndexer } from './UnifiedIndexer.js';
import type { SearchCriteria } from '../types/index.js';

function categoriesSent(restriction: number[] | undefined, searchType: string): number[] {
	const definition = yaml.load(
		readFileSync('data/indexers/definitions/newznab.yaml', 'utf8')
	) as never;
	const indexer = new UnifiedIndexer({
		record: {
			id: 'i',
			name: 'Hydra',
			definitionId: 'newznab',
			baseUrl: 'http://localhost'
		} as never,
		definition,
		additionalCategories: restriction,
		settings: {}
	});
	const criteria = { searchType, categories: [3000] } as SearchCriteria;
	return (
		indexer as unknown as { applyAdditionalCategories(c: SearchCriteria): SearchCriteria }
	).applyAdditionalCategories(criteria).categories!;
}

describe('indexer category restriction', () => {
	const restriction = [2000, 2040, 3000, 3040, 5000, 5040, 8000];

	it.each([
		['music', [3000, 3040, 8000]],
		['movie', [2000, 2040, 8000]],
		['tv', [5000, 5040, 8000]],
		['basic', restriction]
	])('only sends the categories that fit a %s search', (searchType, expected) => {
		expect(categoriesSent(restriction, searchType)).toEqual(expected);
	});

	it('leaves the search categories alone when there is no restriction', () => {
		expect(categoriesSent(undefined, 'music')).toEqual([3000]);
	});

	it('keeps an empty restriction as an open search', () => {
		expect(categoriesSent([], 'music')).toEqual([]);
	});
});
