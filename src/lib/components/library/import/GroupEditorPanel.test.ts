import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import GroupEditorPanel from './GroupEditorPanel.svelte';

const activeGroup = {
	id: 'g1',
	displayName: 'Show S01E02',
	sourcePath: '/media/show.mkv',
	selectedFilePath: '/media/show.mkv',
	parsedTitle: 'Show',
	parsedSeason: 1,
	parsedEpisode: 2,
	inferredMediaType: 'tv',
	detectedFileCount: 1,
	detectedSeasons: [1],
	matches: []
};

function renderPanel() {
	const onEpisodeNumberChange = vi.fn();
	const onSeasonNumberChange = vi.fn();
	const onNumberFieldFocusChange = vi.fn();
	const { container } = render(GroupEditorPanel, {
		activeGroup,
		selectedMediaType: 'tv',
		selectedMatch: null,
		matchCandidates: [],
		seasonNumber: 1,
		episodeNumber: 2,
		episodeEnd: null,
		onEpisodeNumberChange,
		onSeasonNumberChange,
		onNumberFieldFocusChange
	} as never);
	return { container, onEpisodeNumberChange, onSeasonNumberChange, onNumberFieldFocusChange };
}

describe('GroupEditorPanel season and episode fields', () => {
	afterEach(cleanup);

	it('applies the episode while typing, without rewriting the field', async () => {
		const { container, onEpisodeNumberChange } = renderPanel();
		const input = container.querySelector<HTMLInputElement>('#import-episode-input')!;

		// "1-1" reads as episode 1 on the way to "1-12"
		for (const value of ['1-', '1-1', '1-12']) {
			await fireEvent.input(input, { target: { value } });
			expect(input.value).toBe(value);
		}
		expect(onEpisodeNumberChange).toHaveBeenCalledTimes(3);

		await fireEvent.input(input, { target: { value: '03' } });
		await fireEvent.blur(input);
		expect(input.value).toBe('3');
	});

	it('applies the season while typing, but waits when the field is emptied', async () => {
		const { container, onSeasonNumberChange } = renderPanel();
		const input = container.querySelector<HTMLInputElement>('input[type="number"]')!;

		await fireEvent.input(input, { target: { value: '' } });
		expect(onSeasonNumberChange).not.toHaveBeenCalled();

		await fireEvent.input(input, { target: { value: '3' } });
		expect(onSeasonNumberChange).toHaveBeenCalledTimes(1);
	});

	it('reports while either field has focus, so the page can hold its list still', async () => {
		const { container, onNumberFieldFocusChange } = renderPanel();

		for (const selector of ['#import-episode-input', 'input[type="number"]']) {
			const input = container.querySelector<HTMLInputElement>(selector)!;
			await fireEvent.focus(input);
			expect(onNumberFieldFocusChange).toHaveBeenLastCalledWith(true);
			await fireEvent.blur(input);
			expect(onNumberFieldFocusChange).toHaveBeenLastCalledWith(false);
		}
	});
});
