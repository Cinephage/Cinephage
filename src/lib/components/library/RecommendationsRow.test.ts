// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { getTmdb } from '#lib/api/discover.js';
import RecommendationsRow from './RecommendationsRow.svelte';

vi.mock('#lib/api/discover.js', () => ({ getTmdb: vi.fn() }));

const movie = (id: number, title: string) => ({ id, title, media_type: 'movie' });

beforeEach(() => {
	// jsdom has no layout. Keep the right scroll arrow visible without an outro animation.
	vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(1000);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.mocked(getTmdb).mockReset();
});

describe('RecommendationsRow', () => {
	it('shows the recommendations of the title', async () => {
		vi.mocked(getTmdb).mockResolvedValue({ success: true, results: [movie(2, 'Immortals')] });

		render(RecommendationsRow, { intro: false, props: { mediaType: 'movie', tmdbId: 1 } });

		expect((await screen.findAllByText('Immortals')).length).toBeGreaterThan(0);
		expect(getTmdb).toHaveBeenCalledWith('movie/1/recommendations');
	});

	it.each([
		['there are none', () => Promise.resolve({ success: true, results: [] })],
		['TMDB fails', () => Promise.reject(new Error('down'))]
	])('shows nothing when %s', async (_case, answer) => {
		vi.mocked(getTmdb).mockImplementation(answer);

		const { container } = render(RecommendationsRow, {
			intro: false,
			props: { mediaType: 'tv', tmdbId: 1 }
		});
		await new Promise((resolve) => setTimeout(resolve));

		expect(container.textContent?.trim()).toBe('');
	});

	it('does not keep the row of the previous title', async () => {
		vi.mocked(getTmdb).mockResolvedValueOnce({ success: true, results: [movie(2, 'Immortals')] });
		vi.mocked(getTmdb).mockReturnValue(new Promise(() => {}));
		const { rerender, container } = render(RecommendationsRow, {
			intro: false,
			props: { mediaType: 'movie', tmdbId: 1 }
		});
		await screen.findAllByText('Immortals');

		await rerender({ mediaType: 'movie', tmdbId: 9 });

		await vi.waitFor(() => expect(container.textContent).not.toContain('Immortals'));
	});
});
