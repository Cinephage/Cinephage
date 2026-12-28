import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	episodesFindFirst: vi.fn(),
	seriesFindFirst: vi.fn(),
	episodeFilesFindMany: vi.fn(),
	preflight: vi.fn(),
	buildCriteria: vi.fn(),
	searchReleases: vi.fn(),
	grab: vi.fn()
}));

vi.mock('#lib/server/db/index.js', () => ({
	db: {
		query: {
			episodes: { findFirst: mocks.episodesFindFirst },
			series: { findFirst: mocks.seriesFindFirst },
			episodeFiles: { findMany: mocks.episodeFilesFindMany }
		}
	}
}));

vi.mock('#lib/server/indexers/search/profile-indexer-filter.js', () => ({
	resolveAllowedIndexerIds: vi.fn(async () => [])
}));

vi.mock('#lib/server/downloads/GrabService.js', () => ({
	grabService: { grab: mocks.grab }
}));

vi.mock('./search-request.js', () => ({
	preflightIndexerSearch: mocks.preflight,
	buildSearchCriteria: mocks.buildCriteria,
	searchReleases: mocks.searchReleases
}));

const { searchForEpisode } = await import('./search-episode.js');

const altTitles = {
	getSeriesSearchTitlesWithRefresh: vi.fn(async () => [])
};

function release(title: string) {
	return {
		title,
		guid: title,
		infoHash: 'hash-1',
		magnetUrl: 'magnet:?xt=urn:btih:hash-1',
		downloadUrl: 'https://tracker.example/dl/1',
		indexerId: 'idx-1',
		indexerName: 'Prowlarr',
		protocol: 'torrent',
		size: 1_500_000_000,
		categories: [5000],
		publishDate: new Date('2026-01-01T00:00:00Z'),
		parsed: { resolution: '1080p' },
		totalScore: 500,
		rejected: false,
		tmdbId: 1399,
		tvdbId: 121361,
		imdbId: 'tt0944947'
	};
}

describe('searchForEpisode - grab payload', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.episodesFindFirst.mockResolvedValue({
			id: 'episode-1',
			seriesId: 'series-1',
			seasonNumber: 1,
			episodeNumber: 2
		});
		mocks.seriesFindFirst.mockResolvedValue({
			id: 'series-1',
			title: 'A Series',
			monitored: true,
			scoringProfileId: null
		});
		mocks.episodeFilesFindMany.mockResolvedValue([]);
		mocks.preflight.mockResolvedValue({ ok: true, indexerManager: {} });
		mocks.buildCriteria.mockReturnValue({});
		mocks.searchReleases.mockResolvedValue({
			releases: [release('A.Series.S01E02.1080p.WEB-DL')],
			rejectedCount: 0
		});
		mocks.grab.mockResolvedValue({ success: true, download: { queueId: 'queue-1' } });
	});

	it('sends the release identity the shared mapping carries, not only download coordinates', async () => {
		const result = await searchForEpisode({ episodeId: 'episode-1' }, altTitles as never);

		expect(result.success).toBe(true);
		expect(mocks.grab).toHaveBeenCalledTimes(1);
		expect(mocks.grab).toHaveBeenCalledWith(
			expect.objectContaining({
				release: expect.objectContaining({
					title: 'A.Series.S01E02.1080p.WEB-DL',
					infoHash: 'hash-1',
					downloadUrl: 'https://tracker.example/dl/1',
					indexerId: 'idx-1',
					indexerName: 'Prowlarr',
					size: 1_500_000_000,
					protocol: 'torrent',
					tmdbId: 1399,
					tvdbId: 121361,
					imdbId: 'tt0944947'
				})
			})
		);
	});

	describe('when a release is refused', () => {
		const refuse = (rejectionType: string, reason: string) => ({
			success: false,
			decision: { accepted: false, reason, rejectionType }
		});
		const titles = ['2160p.A', '2160p.B', '1080p'];
		const tried = () => mocks.grab.mock.calls.map(([request]) => request.release.title);
		const search = () => searchForEpisode({ episodeId: 'episode-1' }, altTitles as never);

		beforeEach(() => {
			mocks.grab.mockReset();
			mocks.grab.mockResolvedValue({ success: true, download: { queueId: 'queue-1' } });
			mocks.searchReleases.mockResolvedValue({ releases: titles.map(release), rejectedCount: 0 });
		});

		it('goes on to the next one if it was for the resolution', async () => {
			mocks.grab
				.mockResolvedValueOnce(refuse('desired_quality', 'above the ceiling'))
				.mockResolvedValueOnce(refuse('desired_quality', 'above the ceiling'));

			expect(await search()).toMatchObject({ success: true, releaseName: '1080p' });
			expect(tried()).toEqual(titles);
		});

		it('records the same grab reason for the next one', async () => {
			mocks.grab.mockResolvedValueOnce(refuse('desired_quality', 'above the ceiling'));

			await searchForEpisode({ episodeId: 'episode-1', grabReason: 'manual' }, altTitles as never);
			expect(mocks.grab.mock.calls.map(([request]) => request.options.grabReason)).toEqual([
				'manual',
				'manual'
			]);
		});

		it('gives the reason of the first one if none is low enough', async () => {
			mocks.grab
				.mockResolvedValue(refuse('desired_quality', 'later'))
				.mockResolvedValueOnce(refuse('desired_quality', 'first'));

			expect(await search()).toEqual({ success: false, error: 'first', indexersQueried: 1 });
			expect(tried()).toEqual(titles);
		});

		it('stops at any other refusal', async () => {
			mocks.grab
				.mockResolvedValueOnce(refuse('desired_quality', 'above the ceiling'))
				.mockResolvedValueOnce(refuse('blocklisted', 'blocklisted'));

			expect(await search()).toMatchObject({ success: false, error: 'blocklisted' });
			expect(tried()).toEqual(titles.slice(0, 2));
		});

		describe('with a season pack among them', () => {
			const pack = (guid = 'pack') => ({
				...release('1080p.Pack'),
				guid,
				parsed: { resolution: '1080p', episode: { season: 1, isSeasonPack: true } }
			});
			const offer = (...releases: unknown[]) =>
				mocks.searchReleases.mockResolvedValue({ releases, rejectedCount: 0 });
			const grabs = (packResult: unknown) =>
				mocks.grab.mockImplementation(async ({ release: { title } }) => {
					if (title.startsWith('2160p')) return refuse('desired_quality', 'above the ceiling');
					if (title === '1080p.Pack') return packResult;
					return { success: true, download: { queueId: 'queue-1' } };
				});
			const taken = { success: true, download: { queueId: 'queue-pack' } };
			const tooLarge = refuse('size_rejected', 'too large for an episode');

			it.each([
				['without a size limit', taken],
				['with a size limit', tooLarge]
			])('goes past it to the episode, %s', async (_name, packResult) => {
				offer(release('2160p'), pack(), release('1080p'));
				grabs(packResult);

				expect(await search()).toMatchObject({ success: true, releaseName: '1080p' });
				expect(tried()).toEqual(['2160p', '1080p']);
			});

			it('takes nothing if only the pack is left', async () => {
				offer(release('2160p'), pack());
				grabs(taken);

				expect(await search()).toMatchObject({ success: false, error: 'above the ceiling' });
				expect(tried()).toEqual(['2160p']);
			});

			it('still offers it if it comes first', async () => {
				offer(pack(), release('1080p'));
				grabs(taken);

				expect(await search()).toMatchObject({ success: true, releaseName: '1080p.Pack' });
			});

			it.each([
				['missing', []],
				['with a file', [{ id: 'file-1', episodeIds: ['episode-1'] }]]
			])('takes no pack for an episode %s when told so', async (_name, files) => {
				mocks.episodeFilesFindMany.mockResolvedValue(files);
				const withoutPacks = () =>
					searchForEpisode({ episodeId: 'episode-1', withoutPacks: true }, altTitles as never);
				grabs(taken);

				offer(pack(), release('1080p'));
				expect(await withoutPacks()).toMatchObject({ success: true, releaseName: '1080p' });
				offer(pack());
				expect(await withoutPacks()).toMatchObject({ success: false });
				expect(tried()).toEqual(['1080p']);
			});

			it('offers a pointer to the one episode in it', async () => {
				offer(release('2160p'), pack('pack::episode-pointer::s01e02'));
				grabs(taken);

				expect(await search()).toMatchObject({ success: true, releaseName: '1080p.Pack' });
			});
		});

		it('stops at a failed download', async () => {
			mocks.grab.mockResolvedValueOnce({
				success: false,
				decision: { accepted: true },
				error: 'client is down'
			});

			expect(await search()).toMatchObject({ success: false, error: 'client is down' });
			expect(tried()).toEqual(titles.slice(0, 1));
		});
	});
});
