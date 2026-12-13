import { describe, expect, it } from 'vitest';
import {
	filterPages,
	isGlobalSearchShortcut,
	libraryEntries,
	moveSelection,
	normalizeForSearch,
	tmdbEntries,
	type LibraryHit
} from './global-search.js';

function key(
	k: string,
	mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {},
	target: unknown = { tagName: 'BODY' }
) {
	return {
		key: k,
		ctrlKey: false,
		metaKey: false,
		altKey: false,
		shiftKey: false,
		...mods,
		target: target as EventTarget
	};
}

describe('isGlobalSearchShortcut', () => {
	it('opens on Ctrl+K and Cmd+K from anywhere, including text fields', () => {
		expect(isGlobalSearchShortcut(key('k', { ctrlKey: true }))).toBe(true);
		expect(isGlobalSearchShortcut(key('K', { metaKey: true }))).toBe(true);
		expect(isGlobalSearchShortcut(key('k', { ctrlKey: true }, { tagName: 'INPUT' }))).toBe(true);
	});

	it('ignores K with extra modifiers or none', () => {
		expect(isGlobalSearchShortcut(key('k'))).toBe(false);
		expect(isGlobalSearchShortcut(key('k', { ctrlKey: true, shiftKey: true }))).toBe(false);
		expect(isGlobalSearchShortcut(key('k', { ctrlKey: true, altKey: true }))).toBe(false);
	});

	it('opens on a bare slash only outside editable elements', () => {
		expect(isGlobalSearchShortcut(key('/'))).toBe(true);
		expect(isGlobalSearchShortcut(key('/', {}, { tagName: 'INPUT' }))).toBe(false);
		expect(isGlobalSearchShortcut(key('/', {}, { tagName: 'textarea' }))).toBe(false);
		expect(isGlobalSearchShortcut(key('/', {}, { tagName: 'SELECT' }))).toBe(false);
		expect(isGlobalSearchShortcut(key('/', {}, { tagName: 'DIV', isContentEditable: true }))).toBe(
			false
		);
		expect(isGlobalSearchShortcut(key('/', { ctrlKey: true }))).toBe(false);
	});

	it('ignores IME composition and already-handled events', () => {
		expect(isGlobalSearchShortcut({ ...key('k', { ctrlKey: true }), isComposing: true })).toBe(
			false
		);
		expect(isGlobalSearchShortcut({ ...key('/'), defaultPrevented: true })).toBe(false);
	});
});

describe('filterPages', () => {
	const pages = [
		{ href: '/', label: 'Home' },
		{ href: '/discover', label: 'Discover' },
		{ href: '/library/movies', label: 'Library › Movies' },
		{ href: '/settings/general', label: 'Settings › Général' }
	];

	it('returns the first pages for an empty query', () => {
		expect(filterPages(pages, '  ', 2).map((p) => p.href)).toEqual(['/', '/discover']);
	});

	it('matches anywhere in the label, prefix matches first', () => {
		expect(filterPages(pages, 'mo').map((p) => p.href)).toEqual(['/library/movies']);
		expect(filterPages([...pages, { href: '/movies', label: 'Movies' }], 'mov')[0].href).toBe(
			'/movies'
		);
	});

	it('ignores case and accents', () => {
		expect(filterPages(pages, 'GENERAL').map((p) => p.href)).toEqual(['/settings/general']);
		expect(normalizeForSearch('Amélie')).toBe('amelie');
	});
});

describe('result entries', () => {
	const movie: LibraryHit = {
		id: 'm1',
		tmdbId: 603,
		title: 'The Matrix',
		year: 1999,
		posterPath: '/m.jpg',
		hasFile: true
	};
	const show: LibraryHit = {
		id: 's1',
		tmdbId: 1396,
		title: 'Breaking Bad',
		year: 2008,
		posterPath: null,
		hasFile: false
	};

	it('links library rows to their library pages', () => {
		expect(libraryEntries([movie], [show]).map((e) => [e.kind, e.href])).toEqual([
			['movie', '/library/movie/m1'],
			['series', '/library/tv/s1']
		]);
	});

	it('drops TMDB rows already in the library and interleaves movies and TV', () => {
		const rows = tmdbEntries(
			[
				{ id: 603, title: 'The Matrix', release_date: '1999-03-31' },
				{ id: 604, title: 'The Matrix Reloaded', release_date: '2003-05-15' },
				{ id: 605, title: 'The Matrix Revolutions' }
			],
			[
				{ id: 1396, name: 'Breaking Bad' },
				{ id: 9000, name: 'The Matrix Show', first_air_date: '2010-01-01' }
			],
			{ movies: [movie], series: [show] }
		);
		expect(rows.map((r) => r.key)).toEqual(['tmdb-movie:604', 'tmdb-tv:9000', 'tmdb-movie:605']);
		expect(rows[0]).toMatchObject({ href: '/discover/movie/604', year: 2003 });
		expect(rows[1]).toMatchObject({ href: '/discover/tv/9000', year: 2010 });
		expect(rows[2].year).toBeNull();
	});

	it('caps TMDB rows at the limit', () => {
		const many = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, title: `M${i}` }));
		expect(tmdbEntries(many, many, { movies: [], series: [] }, 3)).toHaveLength(3);
	});
});

describe('moveSelection', () => {
	it('wraps at both ends', () => {
		expect(moveSelection(0, -1, 3)).toBe(2);
		expect(moveSelection(2, 1, 3)).toBe(0);
		expect(moveSelection(1, 1, 3)).toBe(2);
	});

	it('handles empty lists and no current selection', () => {
		expect(moveSelection(0, 1, 0)).toBe(-1);
		expect(moveSelection(-1, 1, 4)).toBe(0);
		expect(moveSelection(-1, -1, 4)).toBe(3);
	});
});
