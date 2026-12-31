// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import AutomationPanel from './AutomationPanel.svelte';
import type { RootFolderBasic } from '#lib/types/downloadClient.js';

const scoringProfiles = [{ id: 'balanced', name: 'Balanced' }];

function renderPanel(
	rootFolders: RootFolderBasic[],
	overrides: Record<string, unknown> = {}
) {
	return render(AutomationPanel, {
		props: {
			mediaType: 'movie',
			autoAddBehavior: 'add_only',
			autoAddLimit: 10,
			rootFolderId: '',
			scoringProfileId: '',
			autoAddMonitored: true,
			autoAddScope: 'track',
			rootFolders,
			scoringProfiles,
			...overrides
		}
	});
}

describe('smart-list automation root-folder destination', () => {
	afterEach(() => cleanup());

	it('offers only writable folders for auto-add destinations', () => {
		renderPanel([
			{ id: 'read-only', path: '/media/archive', mediaType: 'movie', readOnly: true },
			{ id: 'writable', path: '/media/movies', mediaType: 'movie', readOnly: false },
			{ id: 'tv', path: '/media/tv', mediaType: 'tv', readOnly: false }
		]);

		const select = screen.getByRole('combobox', { name: /root folder/i }) as HTMLSelectElement;
		const options = Array.from(select.options);
		expect(options.map((option) => option.value)).toEqual(['', 'writable']);
		expect(screen.getByText('/media/movies')).toBeTruthy();
		expect(screen.queryByText('/media/archive')).toBeNull();
	});

	it('explains when no writable folder exists for the media type', () => {
		renderPanel([
			{ id: 'read-only', path: '/media/archive', mediaType: 'movie', readOnly: true },
			{ id: 'tv', path: '/media/tv', mediaType: 'tv', readOnly: false }
		]);

		expect(screen.getByText('No writable Movie root folders configured.')).toBeTruthy();
	});

	it('hides the destination controls while automation is off', () => {
		renderPanel([{ id: 'writable', path: '/media/movies', mediaType: 'movie', readOnly: false }], {
			autoAddBehavior: 'disabled'
		});
		expect(screen.queryByRole('combobox', { name: /root folder/i })).toBeNull();
	});

	it('picks the first writable folder of the media type when automation turns on', async () => {
		renderPanel([
			{ id: 'tv', path: '/media/tv', mediaType: 'tv', readOnly: false },
			{ id: 'writable', path: '/media/movies', mediaType: 'movie', readOnly: false }
		], { autoAddBehavior: 'disabled' });

		expect(screen.queryByRole('combobox', { name: /root folder/i })).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: /add and search for downloads/i }));

		const select = screen.getByRole('combobox', { name: /root folder/i }) as HTMLSelectElement;
		expect(select.value).toBe('writable');
	});

	it('shows the song-scope choice only for music listening lists', () => {
		const folders: RootFolderBasic[] = [
			{ id: 'root', path: '/music', mediaType: 'music', readOnly: false }
		];
		renderPanel(folders, { mediaType: 'music', songScope: true });
		expect(screen.getByRole('button', { name: 'Just that track' })).toBeTruthy();
		expect(screen.getByRole('button', { name: 'The whole album' })).toBeTruthy();
		cleanup();

		renderPanel(folders, { mediaType: 'music', songScope: false });
		expect(screen.queryByRole('button', { name: 'Just that track' })).toBeNull();
	});
});
