// @vitest-environment jsdom
/**
 * The dialog searches for an album or for one of its tracks, and the two lists
 * hold different releases. A grab goes to the album either way, so it has to say
 * from which list its release is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import MusicSearchModal from './MusicSearchModal.svelte';

const fetchMock = vi.hoisted(() => vi.fn());

vi.stubGlobal('fetch', fetchMock);

const TITLE = 'The Paper Lanterns - Paper Boats FLAC';

function candidate(more: Record<string, unknown> = {}) {
	return {
		title: TITLE,
		guid: 'guid-1',
		indexerId: 'indexer-1',
		indexerName: 'Example Indexer',
		size: 40_000_000,
		format: 'flac',
		publishDate: new Date('2026-01-01').toISOString(),
		accepted: true,
		reasons: [],
		...more
	};
}

const answer = (...candidates: object[]) => new Response(JSON.stringify({ candidates }));

/** What a search answers; a test can hold the answer back. */
let search: (url: string) => Promise<Response>;

/** Answer by address: the dialog and its "Acquire via" choice fetch side by side. */
beforeEach(() => {
	cleanup();
	search = async () => answer(candidate());
	fetchMock.mockReset().mockImplementation(async (url: string) => {
		if (url.endsWith('/api/download-clients')) return new Response('[]');
		if (url.endsWith('/api/settings/acquisition')) {
			return new Response(JSON.stringify({ defaultAcquisitionProtocol: 'torrent' }));
		}
		if (url.endsWith('/grab')) {
			return new Response(JSON.stringify({ success: true }), { status: 201 });
		}
		return search(url);
	});
});

const dialog = {
	open: true,
	albumId: 'album-1',
	albumTitle: 'Glass Harbour',
	artistName: 'The Paper Lanterns',
	onClose: () => undefined
};

const calls = () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init }));

/** Clicks the download button of the first row and returns what was sent. */
async function clickGrab(container: HTMLElement) {
	const grabButton = [...container.querySelectorAll<HTMLButtonElement>('.btn-primary')].find(
		(button) => !button.classList.contains('join-item')
	);
	await fireEvent.click(grabButton!);
	await waitFor(() => expect(calls().some(({ url }) => url.endsWith('/grab'))).toBe(true));
	const { url, init } = calls().find(({ url }) => url.endsWith('/grab'))!;
	return { url, body: JSON.parse(String(init.body)) as unknown };
}

async function grabFirstRow(track: { trackId?: string; trackTitle?: string }) {
	const { container } = render(MusicSearchModal, { props: { ...dialog, ...track } });
	await screen.findAllByText(TITLE);
	const { url, body } = await clickGrab(container);
	return { search: calls().find(({ url }) => url.endsWith('/search'))?.url, grab: url, body };
}

/**
 * The album page keeps one dialog for the album and its songs. The search of
 * `first` answers after the dialog was closed and opened for `second`, and
 * before the search of `second` does.
 */
async function grabAfterLateList(
	first: { trackId?: string; trackTitle?: string },
	second: { trackId?: string; trackTitle?: string }
) {
	const pending: Array<(response: Response) => void> = [];
	search = () => new Promise((resolve) => pending.push(resolve));
	const { container, rerender } = render(MusicSearchModal, {
		props: { ...dialog, trackId: undefined, trackTitle: undefined, ...first }
	});
	await waitFor(() => expect(pending).toHaveLength(1));
	await rerender({ open: false });
	await rerender({ open: true, trackId: undefined, trackTitle: undefined, ...second });
	await waitFor(() => expect(pending).toHaveLength(2));
	pending[0](answer(candidate({ guid: 'guid-late', title: 'A late answer' })));
	// Long enough for the dialog to read the answer
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(screen.queryAllByText('A late answer')).toEqual([]);
	pending[1](answer(candidate()));
	await screen.findAllByText(TITLE);
	return (await clickGrab(container)).body;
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

	const song = { trackId: 'track-2', trackTitle: 'Paper Boats' };

	it('leaves the album list that answers in the dialog of a song out', async () => {
		expect(await grabAfterLateList({}, song)).toEqual({
			releaseGuid: 'guid-1',
			trackId: 'track-2',
			acquisitionProtocol: 'torrent'
		});
	});

	it('leaves the list of a song that answers in the dialog of the album out', async () => {
		expect(await grabAfterLateList(song, {})).toEqual({
			releaseGuid: 'guid-1',
			acquisitionProtocol: 'torrent'
		});
	});

	it('shows the folder and file name of a Soulseek file, and nothing on other rows', async () => {
		const peerFile = 'Paper Boats (Instrumentals)/02 Paper Boats.flac';
		search = async () =>
			answer(
				candidate({ guid: 'slskd-1', indexerName: 'slskd \u00b7 examplepeer', peerFile }),
				candidate()
			);
		const { container } = render(MusicSearchModal, { props: { ...dialog, ...song } });
		await screen.findAllByText(TITLE);
		const [soulseek, indexer] = container.querySelectorAll<HTMLElement>('.space-y-3 > div');

		// One line for narrow screens and one for wide ones; the hover has all of it.
		const lines = within(soulseek).getAllByText(peerFile);
		expect(lines.map((line) => line.title)).toEqual([peerFile, peerFile]);
		expect(indexer.textContent).not.toContain('Paper Boats (Instrumentals)');
		expect(indexer.querySelector('[title*=".flac"]')).toBeNull();

		// A narrow screen has no hover, so the opened row writes it out.
		await fireEvent.click(within(soulseek).getAllByTitle(/expand/i)[0]);
		expect(within(soulseek).getAllByText(peerFile)).toHaveLength(3);
	});
});
