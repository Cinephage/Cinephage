// @vitest-environment jsdom
/**
 * The dialog searches for an album or for one of its tracks, and the two lists
 * hold different releases. A grab goes to the album either way, so it has to say
 * from which list its release is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import MusicSearchModal from './MusicSearchModal.svelte';

const fetchMock = vi.hoisted(() => vi.fn());

vi.stubGlobal('fetch', fetchMock);

/** Answer by address: the dialog and its "Acquire via" choice fetch side by side. */
beforeEach(() => {
	cleanup();
	fetchMock.mockReset().mockImplementation(async (url: string) => {
		if (url.endsWith('/api/download-clients')) return new Response('[]');
		if (url.endsWith('/api/settings/acquisition')) {
			return new Response(JSON.stringify({ defaultAcquisitionProtocol: 'torrent' }));
		}
		if (url.endsWith('/grab')) {
			return new Response(JSON.stringify({ success: true }), { status: 201 });
		}
		return new Response(
			JSON.stringify({
				candidates: [
					{
						title: 'The Paper Lanterns - Paper Boats FLAC',
						guid: 'guid-1',
						indexerId: 'indexer-1',
						indexerName: 'Example Indexer',
						size: 40_000_000,
						format: 'flac',
						publishDate: new Date('2026-01-01').toISOString(),
						accepted: true,
						reasons: []
					}
				]
			})
		);
	});
});

async function grabFirstRow(track: { trackId?: string; trackTitle?: string }) {
	const { container } = render(MusicSearchModal, {
		props: {
			open: true,
			albumId: 'album-1',
			albumTitle: 'Glass Harbour',
			artistName: 'The Paper Lanterns',
			...track,
			onClose: vi.fn()
		}
	});
	await screen.findAllByText('The Paper Lanterns - Paper Boats FLAC');
	const grabButton = [...container.querySelectorAll<HTMLButtonElement>('.btn-primary')].find(
		(button) => !button.classList.contains('join-item')
	);
	await fireEvent.click(grabButton!);
	const calls = () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init }));
	await waitFor(() => expect(calls().some(({ url }) => url.endsWith('/grab'))).toBe(true));
	const { url, init } = calls().find(({ url }) => url.endsWith('/grab'))!;
	return {
		search: calls().find(({ url }) => url.endsWith('/search'))?.url,
		grab: url,
		body: JSON.parse(String(init.body)) as unknown
	};
}

describe('MusicSearchModal', () => {
	it('names the track when it grabs from the list of a track', async () => {
		expect(await grabFirstRow({ trackId: 'track-2', trackTitle: 'Paper Boats' })).toEqual({
			search: '/api/music/tracks/track-2/search',
			grab: '/api/music/albums/album-1/grab',
			body: { releaseGuid: 'guid-1', trackId: 'track-2', acquisitionProtocol: 'torrent' }
		});
	});

	it('names no track when it grabs from the list of an album (control)', async () => {
		expect(await grabFirstRow({})).toEqual({
			search: '/api/music/albums/album-1/search',
			grab: '/api/music/albums/album-1/grab',
			body: { releaseGuid: 'guid-1', acquisitionProtocol: 'torrent' }
		});
	});
});
