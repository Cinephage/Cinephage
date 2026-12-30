// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { Creator, CrewMember } from '#lib/types/tmdb.js';
import CrewList from './CrewList.svelte';

const member = (id: number, name: string, job: string) => ({ id, name, job }) as CrewMember;

describe('CrewList', () => {
	afterEach(() => {
		cleanup();
	});

	it('links each director to their crew credits', () => {
		const { container } = render(CrewList, {
			props: { crew: [member(1, 'Lana', 'Director'), member(2, 'Lilly', 'Director')] }
		});

		expect(screen.getByRole('link', { name: 'Lana' }).getAttribute('href')).toBe(
			'/discover/person/1?tab=crew'
		);
		expect(screen.getByRole('link', { name: 'Lilly' }).getAttribute('href')).toBe(
			'/discover/person/2?tab=crew'
		);
		expect(container.textContent).toMatch(/Lana,\s+Lilly/);
	});

	it('links writers, screenplay credits included', () => {
		render(CrewList, {
			props: { crew: [member(3, 'Charlie', 'Writer'), member(4, 'Sam', 'Screenplay')] }
		});

		expect(screen.getByRole('link', { name: 'Charlie' })).toBeTruthy();
		expect(screen.getByRole('link', { name: 'Sam' }).getAttribute('href')).toBe(
			'/discover/person/4?tab=crew'
		);
	});

	it('links each creator of a series', () => {
		render(CrewList, { props: { creators: [{ id: 5, name: 'Vince' } as Creator] } });

		expect(screen.getByRole('link', { name: 'Vince' }).getAttribute('href')).toBe(
			'/discover/person/5?tab=crew'
		);
	});
});
