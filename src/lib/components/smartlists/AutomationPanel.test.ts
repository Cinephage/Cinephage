// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import AutomationPanel from './AutomationPanel.svelte';
import type { RootFolderBasic } from '#lib/types/downloadClient.js';

const scoringProfiles = [{ id: 'balanced', name: 'Balanced', mediaKind: 'movie' }];
const musicProfiles = [{ id: 'lossless', name: 'Lossless', mediaKind: 'music' }];

function renderPanel(rootFolders: RootFolderBasic[], overrides: Record<string, unknown> = {}) {
	return render(AutomationPanel, {
		props: {
			mediaType: 'movie',
			addScope: 'track',
			allowTrackScope: false,
			autoAddBehavior: 'add_only',
			autoAddLimit: 10,
			rootFolderId: '',
			scoringProfileId: '',
			autoAddMonitored: true,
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
		renderPanel(
			[
				{ id: 'tv', path: '/media/tv', mediaType: 'tv', readOnly: false },
				{ id: 'writable', path: '/media/movies', mediaType: 'movie', readOnly: false }
			],
			{ autoAddBehavior: 'disabled' }
		);

		expect(screen.queryByRole('combobox', { name: /root folder/i })).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: /add and search for downloads/i }));

		const select = screen.getByRole('combobox', { name: /root folder/i }) as HTMLSelectElement;
		expect(select.value).toBe('writable');
	});
});

describe('music add scope', () => {
	afterEach(() => cleanup());

	const folders: RootFolderBasic[] = [
		{ id: 'music-root', path: '/music', mediaType: 'music', readOnly: false }
	];

	it('offers three scopes for a listening list and two for an album-only source', () => {
		renderPanel(folders, {
			mediaType: 'music',
			allowTrackScope: true,
			scoringProfiles: musicProfiles
		});
		expect(screen.getByRole('button', { name: /Just the track/i })).toBeTruthy();
		expect(screen.getByRole('button', { name: /Whole album/i })).toBeTruthy();
		expect(screen.getByRole('button', { name: /Artist discography/i })).toBeTruthy();
		cleanup();

		renderPanel(folders, {
			mediaType: 'music',
			allowTrackScope: false,
			scoringProfiles: musicProfiles
		});
		expect(screen.queryByRole('button', { name: /Just the track/i })).toBeNull();
		expect(screen.getByRole('button', { name: /Whole album/i }).getAttribute('aria-pressed')).toBe(
			'true'
		);
	});

	it('says the track limit only caps single-track saves and lets albums bypass it', () => {
		renderPanel(folders, {
			mediaType: 'music',
			allowTrackScope: true,
			scoringProfiles: musicProfiles
		});
		expect(screen.getByText('Tracks per refresh')).toBeTruthy();
		expect(
			screen.getByText(
				'Caps single-track saves per refresh. Whole albums and discographies bypass this limit.'
			)
		).toBeTruthy();
	});

	it('switches the automation hint with the chosen scope', async () => {
		renderPanel(folders, {
			mediaType: 'music',
			allowTrackScope: true,
			scoringProfiles: musicProfiles
		});
		expect(screen.getByText(/album picks and up to the track limit/i)).toBeTruthy();
		await fireEvent.click(screen.getByRole('button', { name: /Artist discography/i }));
		expect(screen.getByText(/every studio album and EP of each pick/i)).toBeTruthy();
		expect(screen.getByText(/an indexer search for each newly added album/i)).toBeTruthy();
		const limit = screen.getByLabelText('Tracks per refresh') as HTMLInputElement;
		expect(limit.disabled).toBe(true);
		expect(
			screen.getByText(/Not used while the scope is Whole album or Artist discography/i)
		).toBeTruthy();
	});
});
