// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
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

describe('SectionRow arrows', () => {
	it('scrolls to the start of a card', async () => {
		const step = 190;
		vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
		vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(3000);
		vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (
			this: HTMLElement
		) {
			return this.parentElement ? [...this.parentElement.children].indexOf(this) * step : 0;
		});
		const scrollTo = vi.fn();
		HTMLElement.prototype.scrollTo = scrollTo as unknown as typeof HTMLElement.prototype.scrollTo;
		const items = Array.from({ length: 15 }, (_, id) => ({
			id,
			credit_id: String(id),
			character: `Role ${id}`
		}));
		render(SectionRow<Credit>, { intro: false, props: { title: 'Cast', items, cardSnippet } });

		screen.getByRole('button', { name: /right/i }).click();

		// Three quarters of the row are 750 px: 3.9 cards, so four.
		expect(scrollTo).toHaveBeenCalledWith({ left: 4 * step, behavior: 'smooth' });
	});
});

describe('SectionRow snapping', () => {
	it('snaps after a touch, and not after mouse or wheel input', async () => {
		render(SectionRow<Credit>, {
			intro: false,
			props: { title: 'Cast', items: [{ id: 1, credit_id: '1', character: 'Role' }], cardSnippet }
		});
		const row = screen.getByText('Role').closest('.overflow-x-auto') as HTMLElement;
		const press = async (pointerType: string) => {
			const event = new Event('pointerdown', { bubbles: true });
			Object.assign(event, { pointerType });
			await fireEvent(row, event);
		};

		await press('touch');
		expect(row.classList.contains('snap-mandatory')).toBe(true);
		await fireEvent.wheel(row);
		expect(row.classList.contains('snap-mandatory')).toBe(false);
		await press('touch');
		await press('mouse');
		expect(row.classList.contains('snap-mandatory')).toBe(false);
	});
});

describe('SectionRow background', () => {
	const row = (props: { onPlainPage?: boolean }) => {
		const items: Credit[] = [{ id: 1, credit_id: 'credit-one', character: 'First role' }];
		const { container } = render(SectionRow<Credit>, {
			intro: false,
			props: { title: 'Cast', items, cardSnippet, ...props }
		});
		return container.querySelector('.overflow-x-auto')?.classList;
	};

	it('is opaque on the plain page only, so that rows on artwork do not cover it', () => {
		expect(row({ onPlainPage: true })?.contains('bg-base-100')).toBe(true);
		cleanup();
		expect(row({})?.contains('bg-base-100')).toBe(false);
		cleanup();
		expect(row({})?.contains('will-change-transform')).toBe(true);
	});
});
