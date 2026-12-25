// @vitest-environment jsdom
/**
 * A discography search files each release under the album it names, and a grab
 * targets that album - the album is the unit the queue row hangs off, even
 * though the modal itself (the same interactive list/filters/block pieces
 * MusicSearchModal uses) renders every album's releases as one flat list.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/svelte';
import ArtistReleasesModal from './ArtistReleasesModal.svelte';

const fetchMock = vi.hoisted(() => vi.fn());

vi.stubGlobal('fetch', fetchMock);

function candidate(overrides: Record<string, unknown> = {}) {
	return {
		title: 'Chris Webby - Asylum (2026) 320',
		guid: '/post/asylum',
		indexerId: 'rarbg',
		indexerName: 'TheRARBG',
		size: 146_905_498,
		seeders: 17,
		format: 'mp3',
		bitrateKbps: 320,
		publishDate: new Date('2026-01-01').toISOString(),
		accepted: true,
		reasons: [],
		albumId: 'album-asylum',
		albumTitle: 'Asylum',
		...overrides
	};
}

/** Answer by address: the modal and its "Acquire via" choice fetch side by side. */
function respond(search: unknown, grab: unknown = {}) {
	fetchMock.mockImplementation(async (url: string) => {
		if (url.endsWith('/api/download-clients')) return new Response('[]');
		if (url.endsWith('/api/settings/acquisition')) {
			return new Response(JSON.stringify({ defaultAcquisitionProtocol: 'torrent' }));
		}
		if (url.endsWith('/grab')) return new Response(JSON.stringify(grab), { status: 201 });
		return new Response(JSON.stringify(search), { status: 200 });
	});
}

beforeEach(() => {
	fetchMock.mockReset();
	cleanup();
});

describe('ArtistReleasesModal', () => {
	it('lists releases from every album and grabs through the album each one names', async () => {
		respond(
			{
				candidates: [
					candidate(),
					candidate({
						title: 'Chris Webby - The White Noise LP (2026) FLAC',
						guid: '/post/white-noise',
						albumId: 'album-white-noise',
						albumTitle: 'The White Noise LP',
						format: 'flac'
					})
				]
			},
			{ success: true, title: 'Asylum' }
		);

		const { container } = render(ArtistReleasesModal, {
			props: { open: true, artistId: 'artist-1', artistName: 'Chris Webby', onClose: vi.fn() }
		});

		await waitFor(() => expect(screen.getAllByText(/Asylum/).length).toBeGreaterThan(0));
		expect(screen.getAllByText(/The White Noise LP/).length).toBeGreaterThan(0);

		const grabButton = [...container.querySelectorAll<HTMLButtonElement>('.btn-primary')].find(
			(button) => !button.classList.contains('join-item')
		);
		await fireEvent.click(grabButton!);

		await waitFor(() =>
			expect(fetchMock).toHaveBeenCalledWith('/api/music/albums/album-asylum/grab', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ releaseGuid: '/post/asylum', acquisitionProtocol: 'torrent' })
			})
		);
	});

	it('says there are no results when the search returns none', async () => {
		respond({ candidates: [] });

		render(ArtistReleasesModal, {
			props: { open: true, artistId: 'artist-1', artistName: 'Chris Webby', onClose: vi.fn() }
		});

		await waitFor(() => expect(screen.getByText('No results found')).toBeTruthy());
	});
});
