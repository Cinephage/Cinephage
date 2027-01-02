// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/svelte';
import MediaSearchModal from './MediaSearchModal.svelte';
import { ApiError } from '#lib/api/client.js';

const getSeriesMock = vi.hoisted(() => vi.fn());
const getMovieMock = vi.hoisted(() => vi.fn());
const searchReleasesMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/api/library.js', () => ({
	getSeries: getSeriesMock,
	getMovie: getMovieMock
}));

vi.mock('#lib/api/indexers.js', () => ({
	searchReleases: searchReleasesMock
}));

const grabReleaseMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/api/downloads.js', () => ({
	grabRelease: grabReleaseMock
}));

const SERIES_ID = '1a3d9ab6-9bd5-4c40-b8a5-9e035fbaeb49';

function seriesResponse() {
	return {
		success: true,
		series: {
			title: 'Test Show',
			tmdbId: 123,
			imdbId: null,
			tvdbId: null,
			year: 2020,
			scoringProfileId: null,
			episodeCount: 10
		}
	};
}

describe('MediaSearchModal', () => {
	beforeEach(() => {
		getSeriesMock.mockReset();
		getMovieMock.mockReset();
		searchReleasesMock.mockReset();
		getSeriesMock.mockResolvedValue(seriesResponse());
		searchReleasesMock.mockResolvedValue({
			releases: [],
			meta: { totalResults: 0, searchTimeMs: 1 }
		});

		// InteractiveSearchModal fetches these directly via global fetch once open.
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				if (typeof url === 'string' && url.includes('/api/download-clients')) {
					return new Response(JSON.stringify([]), { status: 200 });
				}
				if (typeof url === 'string' && url.includes('/api/settings/acquisition')) {
					return new Response(JSON.stringify({ defaultAcquisitionProtocol: 'torrent' }), {
						status: 200
					});
				}
				return new Response(JSON.stringify([]), { status: 200 });
			})
		);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it('does not re-fetch metadata (and reset the open search) when re-rendered for the same series', async () => {
		const { rerender } = render(MediaSearchModal, {
			props: { open: true, seriesId: SERIES_ID, onClose: vi.fn() }
		});

		await waitFor(() => expect(getSeriesMock).toHaveBeenCalledTimes(1));

		// Once metadata loads, the loading spinner dialog should go away and the
		// real interactive search modal should take over.
		await waitFor(() => expect(screen.queryByText('Test Show')).toBeTruthy());

		// Simulate an unrelated parent re-render while the modal stays open for
		// the same series (e.g. background download counters updating elsewhere
		// on the page) by re-rendering with a fresh onClose callback identity.
		await rerender({ open: true, seriesId: SERIES_ID, onClose: vi.fn() });

		// Metadata must not be re-fetched, and the search UI must not flash back
		// to the loading spinner.
		expect(getSeriesMock).toHaveBeenCalledTimes(1);
		expect(screen.queryByText('Test Show')).toBeTruthy();
	});

	it('re-fetches metadata when the modal is reopened for a different series', async () => {
		const OTHER_SERIES_ID = '2b4e0bc7-0ce6-5d51-c9b6-0f146bcfc50';
		const { rerender } = render(MediaSearchModal, {
			props: { open: true, seriesId: SERIES_ID, onClose: vi.fn() }
		});

		await waitFor(() => expect(getSeriesMock).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(screen.queryByText('Test Show')).toBeTruthy());

		await rerender({ open: false, seriesId: SERIES_ID, onClose: vi.fn() });
		await rerender({ open: true, seriesId: OTHER_SERIES_ID, onClose: vi.fn() });

		await waitFor(() => expect(getSeriesMock).toHaveBeenCalledTimes(2));
		expect(getSeriesMock).toHaveBeenLastCalledWith(OTHER_SERIES_ID);
	});

	it('targets the right episode on grab without a resolveEpisodeIds prop (add-to-library flow)', async () => {
		getSeriesMock.mockResolvedValue({
			success: true,
			series: {
				...seriesResponse().series,
				seasons: [
					{
						episodes: [
							{ id: 'ep-1-1', seasonNumber: 1, episodeNumber: 1 },
							{ id: 'ep-1-2', seasonNumber: 1, episodeNumber: 2 }
						]
					}
				]
			}
		});
		searchReleasesMock.mockResolvedValue({
			releases: [
				{
					guid: 'release-1',
					title: 'Test.Show.S01E02.1080p.WEB-DL-GROUP',
					downloadUrl: 'http://indexer.example/torrent',
					size: 2_000_000_000,
					publishDate: new Date().toISOString(),
					indexerId: 'indexer-1',
					indexerName: 'Test Indexer',
					protocol: 'torrent',
					torrent: { minimumRatio: 1.1, minimumSeedTime: 4320 },
					episodeMatch: { season: 1, episodes: [2] }
				}
			],
			meta: { totalResults: 1, searchTimeMs: 1 }
		});
		grabReleaseMock.mockResolvedValue({ success: true });

		const { container } = render(MediaSearchModal, {
			props: { open: true, seriesId: SERIES_ID, onClose: vi.fn() }
		});

		await waitFor(() =>
			expect(screen.getAllByText('Test.Show.S01E02.1080p.WEB-DL-GROUP').length).toBeGreaterThan(0)
		);
		// The row's grab button is icon-only; the sort toggles share its classes but carry text.
		const grabButton = [...container.querySelectorAll('button.btn-primary.btn-xs')].find(
			(button) => button.textContent?.trim() === ''
		);
		expect(grabButton).toBeTruthy();
		await fireEvent.click(grabButton!);

		await waitFor(() => expect(grabReleaseMock).toHaveBeenCalledTimes(1));
		expect(grabReleaseMock).toHaveBeenCalledWith(
			expect.objectContaining({
				seriesId: SERIES_ID,
				mediaType: 'tv',
				seasonNumber: 1,
				episodeIds: ['ep-1-2'],
				// The tracker's own seeding requirement goes with the grab.
				minimumRatio: 1.1,
				minimumSeedTime: 4320
			})
		);
	});

	/** Blocks the only search result from the dialog and returns what was posted. */
	async function blockTheOnlyRelease(media: {
		movieId?: string;
		seriesId?: string;
		season?: number;
		episode?: number;
	}) {
		searchReleasesMock.mockResolvedValue({
			releases: [
				{
					guid: 'release-1',
					title: 'Example.Title.2020.1080p.WEB-DL-GROUP',
					infoHash: 'abc123',
					size: 2_000_000_000,
					publishDate: new Date().toISOString(),
					indexerId: 'indexer-1',
					indexerName: 'Test Indexer',
					protocol: 'torrent'
				}
			],
			meta: { totalResults: 1, searchTimeMs: 1 }
		});
		const fallback = globalThis.fetch;
		const posted = vi.fn();
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				if (url.includes('/api/settings/blocklist')) {
					posted(JSON.parse(init!.body as string));
					return new Response(JSON.stringify({ success: true, id: 'entry-1' }), { status: 200 });
				}
				return fallback(url, init);
			})
		);

		render(MediaSearchModal, { props: { open: true, ...media, onClose: vi.fn() } });

		// Each result row renders its block button twice (narrow and wide layout).
		await waitFor(() => expect(screen.getAllByTitle('Block').length).toBeGreaterThan(0));
		await fireEvent.click(screen.getAllByTitle('Block')[0]);
		// The confirm button is the one that carries the word as its text.
		await fireEvent.click(screen.getByText('Block', { selector: 'button' }));

		await waitFor(() => expect(posted).toHaveBeenCalledTimes(1));
		return posted.mock.calls[0][0];
	}

	const blockRequest = {
		title: 'Example.Title.2020.1080p.WEB-DL-GROUP',
		infoHash: 'abc123',
		indexerId: 'indexer-1',
		size: 2_000_000_000,
		protocol: 'torrent',
		reason: 'manual',
		expiresInHours: 24
	};

	it('blocks a release for the film that was searched', async () => {
		getMovieMock.mockResolvedValue({
			success: true,
			movie: {
				title: 'Example Title',
				tmdbId: 456,
				imdbId: null,
				year: 2020,
				scoringProfileId: null
			}
		});

		const body = await blockTheOnlyRelease({ movieId: 'movie-1' });

		expect(body).toStrictEqual({ ...blockRequest, movieId: 'movie-1' });
	});

	it('blocks a release for the series when one episode was searched', async () => {
		const body = await blockTheOnlyRelease({ seriesId: SERIES_ID, season: 1, episode: 2 });

		expect(body).toStrictEqual({ ...blockRequest, seriesId: SERIES_ID });
	});

	describe('a grab refused as another title', () => {
		async function grabRefusedRelease() {
			getMovieMock.mockResolvedValue({
				success: true,
				movie: {
					title: 'Krieg der Sterne',
					tmdbId: 11,
					imdbId: null,
					year: 1977,
					scoringProfileId: null
				}
			});
			searchReleasesMock.mockResolvedValue({
				releases: [
					{
						guid: 'release-1',
						title: 'Star.Wars.IV.German.DL.1080p.BluRay.x265-GROUP',
						downloadUrl: 'http://indexer.example/nzb',
						size: 2_000_000_000,
						publishDate: new Date().toISOString(),
						indexerId: 'indexer-1',
						indexerName: 'Test Indexer',
						protocol: 'usenet'
					}
				],
				meta: { totalResults: 1, searchTimeMs: 1 }
			});
			grabReleaseMock.mockReset();
			grabReleaseMock
				.mockRejectedValueOnce(
					new ApiError('does not match', 422, {
						success: false,
						error: 'does not match',
						rejectionType: 'identity_mismatch'
					} as never)
				)
				.mockResolvedValue({ success: true });

			const { container } = render(MediaSearchModal, {
				props: { open: true, movieId: 'movie-1', onClose: vi.fn() }
			});
			const findGrab = () =>
				[...container.querySelectorAll('button.btn-primary.btn-xs')].find(
					(button) => button.textContent?.trim() === ''
				);
			await waitFor(() => expect(findGrab()).toBeTruthy());
			await fireEvent.click(findGrab()!);
			await waitFor(() => expect(screen.getByText('Grab anyway')).toBeTruthy());
			expect(grabReleaseMock.mock.calls[0][0]).not.toHaveProperty('identityConfirmed');
			return findGrab;
		}

		it('is sent again with the confirmation', async () => {
			await grabRefusedRelease();
			await fireEvent.click(screen.getByText('Grab anyway'));

			await waitFor(() => expect(grabReleaseMock).toHaveBeenCalledTimes(2));
			expect(grabReleaseMock.mock.calls[1][0]).toMatchObject({
				movieId: 'movie-1',
				identityConfirmed: true
			});
			expect(screen.queryByText('Grab anyway')).toBeNull();
		});

		it('is not sent again when the user cancels', async () => {
			const findGrab = await grabRefusedRelease();
			await fireEvent.click(screen.getByText('Cancel'));

			await waitFor(() => expect(screen.queryByText('Grab anyway')).toBeNull());
			expect(grabReleaseMock).toHaveBeenCalledTimes(1);
			await waitFor(() => expect(findGrab()).toBeTruthy());
			expect(screen.queryByText('Failed')).toBeNull();
		});
	});
});
