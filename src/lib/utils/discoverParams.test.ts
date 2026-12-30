import { describe, expect, it } from 'vitest';

import {
	hasActiveDiscoverFilters,
	isDefaultView,
	parseDiscoverParams,
	parseKeywordIds
} from './discoverParams.js';

function paramsFrom(query: string) {
	return parseDiscoverParams(new URLSearchParams(query));
}

describe('parseDiscoverParams', () => {
	it('reads the with_networks filter', () => {
		const params = paramsFrom('with_networks=56,13');
		expect(params.withNetworks).toBe('56,13');
	});

	it('defaults with_networks to empty', () => {
		expect(paramsFrom('').withNetworks).toBe('');
	});
});

describe('parseKeywordIds', () => {
	it('splits comma- and pipe-separated id lists', () => {
		expect(parseKeywordIds('207317,260365')).toEqual([207317, 260365]);
		expect(parseKeywordIds('207317|260365|255088')).toEqual([207317, 260365, 255088]);
	});

	it('drops junk instead of returning NaN', () => {
		expect(parseKeywordIds('207317,,abc|')).toEqual([207317]);
		expect(parseKeywordIds(null)).toEqual([]);
	});
});

describe('isDefaultView', () => {
	it('stays default when no filters are set', () => {
		expect(isDefaultView(new URLSearchParams(''), paramsFrom(''))).toBe(true);
	});

	it('leaves the default view when a network filter is present', () => {
		const search = new URLSearchParams('with_networks=56');
		expect(isDefaultView(search, paramsFrom('with_networks=56'))).toBe(false);
	});

	it('leaves the default view when a release status is selected', () => {
		const search = new URLSearchParams('release_status=digital');
		expect(isDefaultView(search, paramsFrom('release_status=digital'))).toBe(false);
		expect(hasActiveDiscoverFilters(paramsFrom('release_status=digital'))).toBe(true);
	});

	it('keeps the default view for an explicit "no origin language" marker', () => {
		const search = new URLSearchParams('with_original_language=none');
		expect(isDefaultView(search, paramsFrom('with_original_language=none'))).toBe(true);
		expect(
			isDefaultView(
				new URLSearchParams('with_original_language=en'),
				paramsFrom('with_original_language=en')
			)
		).toBe(false);
	});
});

describe('hasActiveDiscoverFilters', () => {
	const base = paramsFrom('');

	it('is false for defaults', () => {
		expect(hasActiveDiscoverFilters(base)).toBe(false);
	});

	it('is true when networks are selected', () => {
		expect(hasActiveDiscoverFilters({ ...base, withNetworks: '56' })).toBe(true);
	});
});
