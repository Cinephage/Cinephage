// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { CastMember } from '#lib/types/tmdb.js';
import LibraryCastList from './LibraryCastList.svelte';
import LibraryMovieHeader from './LibraryMovieHeader.svelte';
import LibrarySeriesHeader from './LibrarySeriesHeader.svelte';

const actor = (id: number, name: string, character = 'Role') =>
	({ id, name, character, credit_id: `credit-${id}`, profile_path: null }) as CastMember;

const linkOf = (name: RegExp) => screen.getByRole('link', { name }).getAttribute('href');

describe('LibraryCastList', () => {
	afterEach(() => {
		cleanup();
	});

	it('links every actor to their person page', () => {
		render(LibraryCastList, {
			props: { cast: [actor(8784, 'Daniel Craig', 'Benoit Blanc'), actor(515, 'Glenn Close')] }
		});

		expect(linkOf(/Daniel Craig/)).toBe('/discover/person/8784');
		expect(linkOf(/Glenn Close/)).toBe('/discover/person/515');
	});

	it('shows the first ten actors only', () => {
		const cast = Array.from({ length: 20 }, (_, i) => actor(i + 1, `Actor ${i + 1}`));
		render(LibraryCastList, { props: { cast } });

		expect(screen.getAllByRole('link')).toHaveLength(10);
	});

	it('is used by the movie and the series page', () => {
		const details = {
			original_language: 'en',
			credits: { cast: [actor(8784, 'Daniel Craig')], crew: [] }
		};
		const item = { id: 1, title: 'Test', monitored: true, hasFile: false, files: [] };

		render(LibraryMovieHeader, {
			props: {
				movie: item,
				tmdbMovie: details,
				onMonitorToggle: vi.fn(),
				onSearch: vi.fn()
			} as any
		});
		expect(linkOf(/Daniel Craig/)).toBe('/discover/person/8784');
		cleanup();

		render(LibrarySeriesHeader, {
			props: { series: item, tmdbSeries: details, onMonitorToggle: vi.fn() } as any
		});
		expect(linkOf(/Daniel Craig/)).toBe('/discover/person/8784');
	});
});
