// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import Page from './+page.svelte';

const state = vi.hoisted(() => ({ url: new URL('http://localhost/discover/person/1') }));

vi.mock('$app/state', () => ({ page: state }));

vi.mock('#lib/api/index.js', async (importOriginal) => {
	const section = (id: number, job: object) => ({
		results: [{ id, title: `Film ${id}`, media_type: 'movie', ...job }],
		total_pages: 1,
		total_results: 1
	});
	return {
		...(await importOriginal<typeof import('#lib/api/index.js')>()),
		getPersonCredits: vi.fn(async () => ({
			movies: section(1, { character: 'Self' }),
			crew: section(2, { job: 'Director' })
		}))
	};
});

const data = { person: { id: 1, name: 'Some Director', profile_path: null } } as never;

describe('person page tabs', () => {
	afterEach(() => {
		cleanup();
	});

	it('opens on the acting roles', async () => {
		state.url = new URL('http://localhost/discover/person/1');
		render(Page, { props: { data } });

		expect(await screen.findByText('Film 1')).toBeTruthy();
		expect(screen.queryByText('Film 2')).toBeNull();
	});

	it('opens on the crew credits when the link asks for them', async () => {
		state.url = new URL('http://localhost/discover/person/1?tab=crew');
		render(Page, { props: { data } });

		expect(await screen.findByText('Film 2')).toBeTruthy();
		expect(screen.queryByText('Film 1')).toBeNull();
	});
});
