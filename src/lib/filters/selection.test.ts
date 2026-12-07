import { describe, expect, it } from 'vitest';
import {
	activeFilters,
	applyFacetChange,
	applyKindChange,
	applyReset,
	hasActiveFilters,
	pruneSelection,
	readClearedFacets,
	readSelection,
	removeFacetId,
	withFacetOp,
	writeSelection
} from './index.js';
import type { FacetGroupView, FacetSelection, FacetValue } from './types.js';

function params(init: Record<string, string> = {}): URLSearchParams {
	return new URLSearchParams(init);
}

describe('facet selection', () => {
	it('reads the TMDB vocabulary a movie tab has always used', () => {
		const selection = readSelection(
			params({
				sort_by: 'vote_average.desc',
				with_genres: '28,12',
				with_watch_providers: '8',
				certification: 'PG-13',
				'primary_release_date.gte': '1990-01-01',
				'primary_release_date.lte': '1999-12-31',
				'vote_average.gte': '7',
				with_original_language: 'en',
				with_keywords: '1|2',
				without_keywords: '3'
			}),
			'movie'
		);

		expect(selection.sort).toEqual({ kind: 'scalar', value: 'vote_average.desc' });
		expect(selection.genres).toEqual({ kind: 'ids', ids: ['28', '12'], op: 'all' });
		expect(selection.providers).toEqual({ kind: 'ids', ids: ['8'], op: 'any' });
		expect(selection.certification).toEqual({ kind: 'scalar', value: 'PG-13' });
		expect(selection.year).toEqual({ kind: 'range', min: '1990', max: '1999' });
		expect(selection.rating).toEqual({ kind: 'number', value: '7' });
		expect(selection.language).toEqual({ kind: 'scalar', value: 'en' });
		expect(selection.keywords).toEqual({ kind: 'keywords', include: ['1', '2'], exclude: ['3'] });
	});

	it('writes back exactly the parameters it read', () => {
		const selection: FacetSelection = {
			sort: { kind: 'scalar', value: 'revenue.desc' },
			genres: { kind: 'ids', ids: ['28'] },
			year: { kind: 'range', min: '1990', max: '1999' },
			rating: { kind: 'number', value: '7.5' },
			keywords: { kind: 'keywords', include: ['1'], exclude: [] }
		};
		const url = params({ page: '3' });
		writeSelection(url, selection);

		expect(url.get('page')).toBe('3');
		expect(url.get('sort_by')).toBe('revenue.desc');
		expect(url.get('with_genres')).toBe('28');
		expect(url.get('primary_release_date.gte')).toBe('1990-01-01');
		expect(url.get('primary_release_date.lte')).toBe('1999-12-31');
		expect(url.get('vote_average.gte')).toBe('7.5');
		expect(url.get('with_keywords')).toBe('1');
		expect(url.get('without_keywords')).toBeNull();
	});

	it('drops a rating of zero instead of writing a floor of nothing', () => {
		const url = params({ 'vote_average.gte': '0' });
		writeSelection(url, { rating: { kind: 'number', value: '0' } });
		expect(url.get('vote_average.gte')).toBeNull();
	});

	it('a cleared language writes nothing', () => {
		const url = params({ with_original_language: 'en' });
		writeSelection(url, {});
		expect(url.get('with_original_language')).toBeNull();
		expect(url.toString()).toBe('');
	});

	it('Reset from a URL carrying only the marker is clean', () => {
		const url = params({ with_original_language: 'none' });
		writeSelection(url, {});
		expect(url.toString()).toBe('');
	});

	it('a deliberate override writes the marker and reads as empty', () => {
		const url = params();
		writeSelection(url, {}, new Set(['language']));
		expect(url.get('with_original_language')).toBe('none');
		// The marker is not a selection: the control reads as empty.
		expect(readSelection(url, 'movie').language).toBeUndefined();
		expect(hasActiveFilters(readSelection(url, 'movie'))).toBe(false);
	});

	it('the marker survives an unrelated facet change when passed through', () => {
		const url = params({ with_original_language: 'none' });
		const cleared = readClearedFacets(url, 'movie');
		expect(cleared.has('language')).toBe(true);
		writeSelection(url, { genres: { kind: 'ids', ids: ['28'] } }, cleared);
		expect(url.get('with_original_language')).toBe('none');
		expect(url.get('with_genres')).toBe('28');
	});

	it('a value replaces the marker', () => {
		const url = params({ with_original_language: 'none' });
		writeSelection(url, { language: { kind: 'scalar', value: 'en' } }, new Set(['language']));
		expect(url.get('with_original_language')).toBe('en');
	});

	it('finds no override on a clean URL or on a chosen language', () => {
		expect(readClearedFacets(params(), 'movie').has('language')).toBe(false);
		expect(
			readClearedFacets(params({ with_original_language: 'en' }), 'movie').has('language')
		).toBe(false);
	});

	it('reads the music genre from the legacy parameter and writes the shared one', () => {
		const legacy = readSelection(params({ genre: '132' }), 'music');
		expect(legacy.music_genre).toEqual({ kind: 'ids', ids: ['132'], op: 'any' });

		const url = params({ genre: '132' });
		writeSelection(url, { music_genre: { kind: 'ids', ids: ['132', '116'] } });
		expect(url.get('with_genres')).toBe('132|116');
		expect(url.get('genre')).toBeNull();
	});

	it('does not carry a music genre into a video tab', () => {
		const selection: FacetSelection = {
			music_genre: { kind: 'ids', ids: ['132'] },
			rating: { kind: 'number', value: '7' }
		};
		const pruned = pruneSelection(selection, 'movie');
		expect(pruned.music_genre).toBeUndefined();
		expect(pruned.rating).toEqual({ kind: 'number', value: '7' });

		const url = params({ with_genres: '132', 'vote_average.gte': '7', type: 'movie' });
		writeSelection(url, pruned);
		expect(url.get('with_genres')).toBeNull();
		expect(url.get('vote_average.gte')).toBe('7');
	});

	it('drops facets the target kind does not offer, and keeps the ones it does', () => {
		const selection: FacetSelection = {
			certification: { kind: 'scalar', value: 'PG-13' },
			networks: { kind: 'ids', ids: ['213'] },
			genres: { kind: 'ids', ids: ['18'] }
		};
		expect(pruneSelection(selection, 'tv')).toEqual({
			networks: { kind: 'ids', ids: ['213'] },
			genres: { kind: 'ids', ids: ['18'] }
		});
		expect(pruneSelection(selection, 'movie')).toEqual({
			certification: { kind: 'scalar', value: 'PG-13' },
			genres: { kind: 'ids', ids: ['18'] }
		});
	});

	it('treats sort as a view preference, not an active filter', () => {
		expect(hasActiveFilters({ sort: { kind: 'scalar', value: 'revenue.desc' } })).toBe(false);
		expect(hasActiveFilters({ genres: { kind: 'ids', ids: ['28'] } })).toBe(true);
	});

	it('applies and unwinds a seasonal preset through the same two parameters', () => {
		const url = params({ type: 'movie' });
		writeSelection(url, { seasonal: { kind: 'scalar', value: 'christmas' } });
		expect(url.get('with_original_language')).toBeNull();
		expect(url.get('with_keywords')).toBe('207317|260365|255088');
		expect(url.get('vote_average.gte')).toBe('6');
		expect(readSelection(url, 'movie').seasonal).toEqual({
			kind: 'scalar',
			value: 'christmas'
		});

		writeSelection(url, {});
		expect(url.get('with_keywords')).toBeNull();
		expect(url.get('vote_average.gte')).toBeNull();
	});
});

describe('active filter summary', () => {
	const groups: FacetGroupView[] = [
		{
			id: 'sort',
			label: '',
			facets: [
				{
					id: 'sort',
					label: 'Sort By',
					control: 'single',
					options: [{ id: 'popularity.desc', label: 'Most Popular' }],
					value: { kind: 'scalar', value: 'popularity.desc' }
				}
			]
		},
		{
			id: 'content',
			label: 'Content',
			facets: [
				{
					id: 'genres',
					label: 'Genres',
					control: 'multi',
					options: [
						{ id: '28', label: 'Action' },
						{ id: '12', label: 'Adventure' }
					],
					badgeKey: 'discover_filterBadgeGenres',
					value: { kind: 'ids', ids: ['28', '12'], op: 'any' }
				},
				{
					id: 'language',
					label: 'Original Language',
					control: 'single',
					options: [{ id: 'en', label: 'English' }],
					value: { kind: 'scalar', value: 'en' }
				},
				{
					id: 'keywords',
					label: 'Keywords',
					control: 'keywords',
					options: [],
					value: null
				}
			]
		},
		{
			id: 'release',
			label: 'Release',
			facets: [
				{
					id: 'year',
					label: 'Release Year',
					control: 'range',
					options: [],
					value: { kind: 'range', min: '1990', max: '' }
				},
				{
					id: 'rating',
					label: 'Min Rating',
					control: 'slider',
					options: [],
					value: { kind: 'number', value: '7' }
				}
			]
		}
	];

	it('names each selected id instead of counting them, and never lists the sort order', () => {
		const active = activeFilters(groups);
		expect(active.map((entry) => entry.id)).toEqual([
			'genres:28',
			'genres:12',
			'language',
			'year',
			'rating'
		]);
		expect(active[0]).toMatchObject({ text: 'Action', facetId: 'genres', valueId: '28' });
		expect(active[1]).toMatchObject({ text: 'Adventure', facetId: 'genres', valueId: '12' });
		expect(active[2].text).toBe('English');
		expect(active[3].text).toBe('1990 – …');
		expect(active[4].text).toBe('7+');
	});

	it('leaves a scalar facet with one chip and no id to remove', () => {
		const language = activeFilters(groups).find((entry) => entry.id === 'language');
		expect(language?.valueId).toBeUndefined();
		expect(language?.facetId).toBe('language');
	});
});

describe('discover URL changes', () => {
	/** A movie panel; `instanceDefault` mimics a stored original-language filter. */
	function moviePanel(instanceDefault?: string): FacetGroupView[] {
		return [
			{
				id: 'content',
				label: 'Content',
				facets: [
					{ id: 'genres', label: 'Genres', control: 'multi', options: [], value: null },
					{
						id: 'language',
						label: 'Original Language',
						control: 'single',
						options: [],
						instanceDefault,
						value: instanceDefault ? { kind: 'scalar', value: instanceDefault } : null
					}
				]
			}
		];
	}
	const musicPanel: FacetGroupView[] = [
		{
			id: 'content',
			label: 'Content',
			facets: [{ id: 'music_genre', label: 'Genre', control: 'single', options: [], value: null }]
		}
	];

	it('Reset without an instance default lands on a clean URL', () => {
		const url = params({ with_original_language: 'none', with_genres: '28' });
		applyReset(url, moviePanel());
		expect(url.toString()).toBe('');
	});

	it('Reset over an instance default switches that default off', () => {
		const url = params({ with_genres: '28' });
		applyReset(url, moviePanel('ja'));
		expect(url.toString()).toBe('with_original_language=none');
	});

	it('Reset on a tab without the language keeps an existing override', () => {
		const url = params({ type: 'music', with_original_language: 'none' });
		applyReset(url, musicPanel);
		expect(url.get('with_original_language')).toBe('none');
	});

	it('clearing the language writes the marker only over an instance default', () => {
		const withDefault = params();
		applyFacetChange(withDefault, {}, moviePanel('ja'), 'language', null);
		expect(withDefault.get('with_original_language')).toBe('none');

		const withoutDefault = params({ with_original_language: 'en' });
		applyFacetChange(
			withoutDefault,
			{ language: { kind: 'scalar', value: 'en' } },
			moviePanel(),
			'language',
			null
		);
		expect(withoutDefault.toString()).toBe('');
	});

	it('picking a language drops the marker', () => {
		const url = params({ with_original_language: 'none' });
		applyFacetChange(url, {}, moviePanel('ja'), 'language', { kind: 'scalar', value: 'en' });
		expect(url.get('with_original_language')).toBe('en');
	});

	it('an unrelated facet change keeps the override, and never adds one', () => {
		const kept = params({ with_original_language: 'none' });
		applyFacetChange(kept, {}, moviePanel('ja'), 'genres', { kind: 'ids', ids: ['28'] });
		expect(kept.get('with_original_language')).toBe('none');

		const clean = params();
		applyFacetChange(clean, {}, moviePanel(), 'seasonal', {
			kind: 'scalar',
			value: 'christmas'
		});
		expect(clean.get('with_original_language')).toBeNull();
	});

	it('switching to music and back keeps the override', () => {
		const url = params({ type: 'movie', with_original_language: 'none' });
		url.set('type', 'music');
		applyKindChange(url, readSelection(url, 'movie'), 'music');
		expect(url.get('with_original_language')).toBe('none');
		url.set('type', 'movie');
		applyKindChange(url, readSelection(url, 'music'), 'movie');
		expect(url.get('with_original_language')).toBe('none');
	});
});

/**
 * A multi-value facet remembers whether its ids mean "any of them" or "all of
 * them"; the URL carries it in the separator, so the value must carry it too or
 * every write would flatten an OR selection into an AND one.
 */
describe('multi-value operator round trip', () => {
	it('reads a pipe list as any-of and a comma list as all-of', () => {
		expect(readSelection(params({ with_genres: '28|35' }), 'movie').genres).toEqual({
			kind: 'ids',
			ids: ['28', '35'],
			op: 'any'
		});
		expect(readSelection(params({ with_genres: '28,35' }), 'movie').genres).toEqual({
			kind: 'ids',
			ids: ['28', '35'],
			op: 'all'
		});
	});

	it('normalises a legacy mixed list to a clean any-of', () => {
		const url = params({ with_genres: '14|878,35' });
		const selection = readSelection(url, 'movie');
		expect(selection.genres).toEqual({ kind: 'ids', ids: ['14', '878', '35'], op: 'any' });
		writeSelection(url, selection);
		expect(url.get('with_genres')).toBe('14|878|35');
	});

	it('writes a new selection with the facet default: genres are any-of', () => {
		const url = params();
		writeSelection(url, { genres: { kind: 'ids', ids: ['28', '35'] } });
		expect(url.get('with_genres')).toBe('28|35');
	});

	it('honours an explicit all-of', () => {
		const url = params();
		writeSelection(url, { genres: { kind: 'ids', ids: ['28', '35'], op: 'all' } });
		expect(url.get('with_genres')).toBe('28,35');
	});

	it('writes providers any-of by default too', () => {
		const url = params();
		writeSelection(url, { providers: { kind: 'ids', ids: ['8', '9'] } });
		expect(url.get('with_watch_providers')).toBe('8|9');
	});

	it('reads a comma-separated network list as any-of and writes it back as pipe', () => {
		const url = params({ with_networks: '56,13' });
		expect(readSelection(url, 'tv').networks).toEqual({
			kind: 'ids',
			ids: ['56', '13'],
			op: 'any'
		});
		writeSelection(url, readSelection(url, 'tv'));
		expect(url.get('with_networks')).toBe('56|13');
	});

	it('keeps the operator when one id is removed, and clears the facet on the last', () => {
		const value: FacetValue = { kind: 'ids', ids: ['28', '35', '12'], op: 'any' };
		expect(removeFacetId(value, '35')).toEqual({ kind: 'ids', ids: ['28', '12'], op: 'any' });
		expect(removeFacetId({ kind: 'ids', ids: ['28'], op: 'any' }, '28')).toBeNull();
		expect(removeFacetId({ kind: 'scalar', value: 'en' }, 'en')).toBeNull();
	});

	it('toggles a facet operator over the same ids', () => {
		const value: FacetValue = { kind: 'ids', ids: ['28', '35'], op: 'any' };
		expect(withFacetOp(value, 'all')).toEqual({ kind: 'ids', ids: ['28', '35'], op: 'all' });
		expect(withFacetOp({ kind: 'keywords', include: ['1'], exclude: [] }, 'all')).toBeNull();
	});
});
