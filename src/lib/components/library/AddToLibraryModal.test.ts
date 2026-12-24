// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import AddToLibraryModal from './AddToLibraryModal.svelte';

const api = vi.hoisted(() => ({
	createMovie: vi.fn(),
	createSeries: vi.fn(),
	bulkAddMovies: vi.fn(),
	getLibraryStatus: vi.fn(),
	getTmdb: vi.fn()
}));

vi.mock('#lib/api/settings.js', () => ({
	getRootFolders: vi.fn().mockResolvedValue(
		['movie', 'tv'].map((mediaType) => ({
			id: `root-${mediaType}`,
			name: mediaType,
			path: `/media/${mediaType}`,
			mediaType,
			mediaSubType: 'standard',
			isDefault: true,
			readOnly: false,
			accessible: true
		}))
	),
	getLibraries: vi.fn().mockResolvedValue({ libraries: [] }),
	getScoringProfiles: vi.fn().mockResolvedValue({
		profiles: [{ id: 'qp-any', name: 'Any', isBuiltIn: true, isDefault: true }]
	}),
	getLibraryClassificationSettings: vi.fn().mockResolvedValue({ enforceAnimeSubtype: false })
}));

vi.mock('#lib/api/subtitles.js', () => ({
	getEffectiveSubtitleProfile: vi
		.fn()
		.mockResolvedValue({ profile: { id: 'lp-en', name: 'English' }, source: 'default' }),
	// Same shape as the endpoint: a bare array, not an envelope.
	getLanguageProfiles: vi.fn().mockResolvedValue([
		{ id: 'lp-en', name: 'English' },
		{ id: 'lp-fr', name: 'French' }
	])
}));

vi.mock('#lib/api/library.js', () => ({
	createMovie: api.createMovie,
	createSeries: api.createSeries,
	bulkAddMovies: api.bulkAddMovies,
	getLibraryStatus: api.getLibraryStatus
}));
vi.mock('#lib/api/music.js', () => ({ addMusicAlbum: vi.fn(), addMusicArtist: vi.fn() }));
vi.mock('#lib/api/discover.js', () => ({ getTmdb: api.getTmdb }));
vi.mock('#lib/api/requests.js', () => ({
	getRequestCounts: vi.fn().mockResolvedValue({ streamAvailable: false })
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({
	toasts: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }
}));

async function openAndPickFrench(mediaType: 'movie' | 'tv') {
	render(AddToLibraryModal, {
		props: { open: true, mediaType, tmdbId: 10, title: 'Some title', onClose: vi.fn() }
	});
	const option = await screen.findByRole('option', { name: 'French' });
	await fireEvent.change(option.closest('select')!, { target: { value: 'lp-fr' } });
}

async function submit() {
	const button = screen
		.getAllByRole('button')
		.find((candidate) => /^Add \+ Search$/.test(candidate.textContent!.trim()));
	await fireEvent.click(button!);
}

describe('AddToLibraryModal language profile', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		api.createMovie.mockResolvedValue({ success: true, id: 'm1' });
		api.createSeries.mockResolvedValue({ success: true, id: 's1' });
		api.bulkAddMovies.mockResolvedValue({ added: 2, errors: [] });
		api.getLibraryStatus.mockResolvedValue({ status: {} });
		api.getTmdb.mockImplementation(async (path: string) =>
			path.startsWith('collection/')
				? {
						id: 5,
						name: 'Some Collection',
						parts: [
							{ id: 10, title: 'Some title' },
							{ id: 11, title: 'Sequel' }
						]
					}
				: {
						title: 'Some title',
						name: 'Some title',
						genres: [],
						belongs_to_collection: { id: 5 },
						seasons: [{ season_number: 1, name: 'Season 1', episode_count: 3 }]
					}
		);
	});
	afterEach(cleanup);

	it.each([
		['movie', api.createMovie],
		['tv', api.createSeries]
	] as const)('lists the profiles and sends the chosen one for a %s', async (mediaType, create) => {
		await openAndPickFrench(mediaType);
		await submit();
		await waitFor(() =>
			expect(create).toHaveBeenCalledWith(expect.objectContaining({ languageProfileId: 'lp-fr' }))
		);
	});

	it('sends the chosen profile and qualities when adding the entire collection', async () => {
		await openAndPickFrench('movie');
		await fireEvent.click(await screen.findByRole('checkbox', { name: /collection/i }));
		await fireEvent.click(screen.getByRole('button', { name: /^2160p/ }));
		await fireEvent.click(screen.getByRole('button', { name: /^1080p/ }));
		await submit();
		await waitFor(() =>
			expect(api.bulkAddMovies).toHaveBeenCalledWith(
				expect.objectContaining({
					tmdbIds: [10, 11],
					languageProfileId: 'lp-fr',
					desiredQualities: ['2160p', '1080p']
				})
			)
		);
	});
});
