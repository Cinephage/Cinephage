// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import ClampedText from './ClampedText.svelte';

/** jsdom lays nothing out, so the two heights are given by hand. */
function layOut(full: number, shown: number) {
	Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
		configurable: true,
		get: () => full
	});
	Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
		configurable: true,
		get: () => shown
	});
}

describe('ClampedText', () => {
	afterEach(() => {
		cleanup();
		Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
		Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
	});

	it('offers no button for text that fits', () => {
		layOut(78, 78);
		render(ClampedText, { props: { text: 'Short.' } });

		expect(screen.queryByRole('button')).toBeNull();
	});

	it('opens and closes text that is cut off', async () => {
		layOut(156, 78);
		render(ClampedText, { props: { text: 'A long summary.' } });
		const paragraph = screen.getByText('A long summary.');
		expect(paragraph.classList.contains('line-clamp-3')).toBe(true);

		await fireEvent.click(screen.getByRole('button', { name: 'Read more' }));
		expect(paragraph.classList.contains('line-clamp-3')).toBe(false);

		await fireEvent.click(screen.getByRole('button', { name: 'Read less' }));
		expect(paragraph.classList.contains('line-clamp-3')).toBe(true);
	});

	it('closes again for another title', async () => {
		layOut(156, 78);
		const { rerender } = render(ClampedText, { props: { text: 'First summary.' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Read more' }));

		await rerender({ text: 'Second summary.' });

		expect(screen.getByRole('button', { name: 'Read more' })).toBeTruthy();
	});
});
