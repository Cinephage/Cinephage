// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import MusicImportSettings from './MusicImportSettings.svelte';

const { updateMusicSettings, toasts } = vi.hoisted(() => ({
	updateMusicSettings: vi.fn(),
	toasts: { success: vi.fn(), error: vi.fn() }
}));

vi.mock('#lib/api/music.js', () => ({ updateMusicSettings }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toasts }));

const box = () =>
	screen.getByRole<HTMLInputElement>('checkbox', { name: /no second copy of a song/i });

describe('the switch for second copies of songs', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		updateMusicSettings.mockResolvedValue({ success: true });
	});
	afterEach(cleanup);

	it.each([false, true])('shows what is stored: %s', (initialSkipSongs) => {
		render(MusicImportSettings, { initialSkipSongs });

		expect(box().checked).toBe(initialSkipSongs);
	});

	it.each([false, true])('saves the other value at once, from %s', async (initialSkipSongs) => {
		render(MusicImportSettings, { initialSkipSongs });

		await fireEvent.click(box());

		expect(updateMusicSettings).toHaveBeenCalledExactlyOnceWith({
			skipSongsAlreadyInLibrary: !initialSkipSongs
		});
		await waitFor(() => expect(toasts.success).toHaveBeenCalledOnce());
		expect(box().checked).toBe(!initialSkipSongs);
	});

	it('goes back when the server refuses', async () => {
		updateMusicSettings.mockRejectedValue(new Error('no'));
		render(MusicImportSettings, { initialSkipSongs: false });

		await fireEvent.click(box());

		await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('no'));
		expect(box().checked).toBe(false);
		expect(box().disabled).toBe(false);
	});
});
