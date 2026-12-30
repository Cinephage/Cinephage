import { describe, expect, it } from 'vitest';

import { EMPTY_FACET_OPTIONS, buildFacetGroups } from './facets.js';

function facet(id: string) {
	return buildFacetGroups('movie', {}, EMPTY_FACET_OPTIONS)
		.flatMap((group) => group.facets)
		.find((entry) => entry.id === id);
}

describe('buildFacetGroups', () => {
	it('gives the seasonal preset a "none" trigger label instead of an empty one', () => {
		const seasonal = facet('seasonal');
		expect(seasonal?.control).toBe('preset');
		expect(seasonal?.value).toBeNull();
		expect(seasonal?.placeholder).toBe('None');
	});

	it('offers the release status for movies, first under the release heading', () => {
		const release = (kind: 'movie' | 'tv') =>
			buildFacetGroups(kind, {}, EMPTY_FACET_OPTIONS).find((group) => group.id === 'release');
		expect(release('movie')?.label).toBe('Release');
		expect(release('movie')?.facets.map((entry) => entry.id)).toEqual([
			'release_status',
			'year',
			'rating'
		]);
		expect(release('tv')?.facets.map((entry) => entry.id)).toEqual(['year', 'rating']);
		expect(facet('release_status')?.options.map((option) => option.label)).toContain(
			'Available - Digital'
		);
	});

	it('shows no kind hint on the release status, on the All tab either', () => {
		const facets = buildFacetGroups('all', {}, EMPTY_FACET_OPTIONS).flatMap(
			(group) => group.facets
		);
		expect(facets.find((entry) => entry.id === 'release_status')?.hint).toBeUndefined();
		expect(facets.find((entry) => entry.id === 'certification')?.hint).toBe('Movies only');
	});

	it('marks only the language facet with the instance default', () => {
		const facets = buildFacetGroups('movie', {}, EMPTY_FACET_OPTIONS, { language: 'ja' }).flatMap(
			(group) => group.facets
		);
		expect(facets.find((facet) => facet.id === 'language')?.instanceDefault).toBe('ja');
		expect(
			facets.filter((facet) => facet.id !== 'language').every((facet) => !facet.instanceDefault)
		).toBe(true);
	});

	it('carries no instance default when none is given', () => {
		const facets = buildFacetGroups('movie', {}, EMPTY_FACET_OPTIONS).flatMap(
			(group) => group.facets
		);
		expect(facets.every((facet) => facet.instanceDefault === undefined)).toBe(true);
	});
});
