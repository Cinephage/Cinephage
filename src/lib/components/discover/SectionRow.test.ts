// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import SectionRow from './SectionRow.svelte';

type Credit = { id: number; credit_id: string; character: string };

const cardSnippet = createRawSnippet<[Credit]>((credit) => ({
	render: () => '<span></span>',
	setup: (element) => {
		element.textContent = credit().character;
	}
}));

beforeEach(() => {
	// jsdom has no layout. Keep the right scroll arrow visible without an outro animation.
	vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(1000);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe('SectionRow item keys', () => {
	it('renders separate credits for the same person', () => {
		const items: Credit[] = [
			{ id: 123, credit_id: 'credit-one', character: 'First role' },
			{ id: 123, credit_id: 'credit-two', character: 'Second role' }
		];

		render(SectionRow<Credit>, {
			intro: false,
			props: {
				title: 'Cast',
				items,
				cardSnippet,
				getItemKey: (credit: Credit) => credit.credit_id
			}
		});

		expect(screen.getByText('First role')).toBeTruthy();
		expect(screen.getByText('Second role')).toBeTruthy();
	});

	it('uses item IDs by default', () => {
		const items: Credit[] = [
			{ id: 123, credit_id: 'credit-one', character: 'First role' },
			{ id: 456, credit_id: 'credit-two', character: 'Second role' }
		];

		render(SectionRow<Credit>, { intro: false, props: { title: 'Cast', items, cardSnippet } });

		expect(screen.getByText('First role')).toBeTruthy();
		expect(screen.getByText('Second role')).toBeTruthy();
	});
});
