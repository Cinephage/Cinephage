import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderEpisode } from '#lib/server/providers/types.js';

const tmdbMock = vi.hoisted(() => ({
	getTVShow: vi.fn(),
	getSeason: vi.fn()
}));
vi.mock('#lib/server/tmdb.js', () => ({ tmdb: tmdbMock }));

const tvmazeMock = vi.hoisted(() => ({
	getTvmazeEpisodes: vi.fn(),
	lookupTvmazeShowId: vi.fn()
}));
vi.mock('#lib/server/providers/tvmaze.js', () => tvmazeMock);

const tvdbMock = vi.hoisted(() => ({
	getSeriesEpisodes: vi.fn(),
	isConfigured: vi.fn()
}));
vi.mock('#lib/server/providers/tvdb.js', () => ({ tvdbClient: tvdbMock }));

const omdbMock = vi.hoisted(() => ({
	getOmdbEpisodes: vi.fn(),
	isOmdbConfigured: vi.fn()
}));
vi.mock('#lib/server/providers/omdb.js', () => omdbMock);

const {
	buildExternalOrderingPlan,
	listExternalOrderings,
	mapExternalOrdering,
	resolveExternalOrderingPlan
} = await import('./external-ordering.js');
type TmdbEpisodeRef = import('./external-ordering.js').TmdbEpisodeRef;

const TODAY = '2026-12-15';

function tmdbEp(
	id: number,
	seasonNumber: number,
	episodeNumber: number,
	airDate: string | null
): TmdbEpisodeRef {
	return {
		id,
		seasonNumber,
		episodeNumber,
		name: `TMDB ${seasonNumber}x${episodeNumber}`,
		overview: `Overview ${id}`,
		airDate,
		runtime: 45
	};
}

/**
 * Lupin as TMDB serves it: Parts 1+2 merged into season 1 (10 episodes),
 * Part 3 as season 2 (7) and Part 4 as season 3 (8).
 */
const PART_DATES = ['2021-01-08', '2021-06-11', '2023-10-05', '2026-10-23'];
function lupinTmdb(): TmdbEpisodeRef[] {
	const episodes: TmdbEpisodeRef[] = [];
	let id = 1000;
	for (let e = 1; e <= 10; e++) episodes.push(tmdbEp(id++, 1, e, PART_DATES[e <= 5 ? 0 : 1]));
	for (let e = 1; e <= 7; e++) episodes.push(tmdbEp(id++, 2, e, PART_DATES[2]));
	for (let e = 1; e <= 8; e++) episodes.push(tmdbEp(id++, 3, e, PART_DATES[3]));
	return episodes;
}

/** Lupin as TVmaze (and IMDb) number it: Parts 1-4 are seasons 1-4. */
function lupinTvmaze(): ProviderEpisode[] {
	const sizes = [5, 5, 7, 8];
	return sizes.flatMap((size, index) =>
		Array.from({ length: size }, (_, e) => ({
			seasonNumber: index + 1,
			episodeNumber: e + 1,
			airDate: PART_DATES[index]
		}))
	);
}

describe('mapExternalOrdering', () => {
	it('renumbers Lupin into four seasons while keeping TMDB episode identity', () => {
		const result = mapExternalOrdering(lupinTmdb(), lupinTvmaze(), TODAY);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		const numbering = result.mapped.map((m) => `${m.seasonNumber}x${m.episodeNumber}`);
		expect(numbering.slice(0, 6)).toEqual(['1x1', '1x2', '1x3', '1x4', '1x5', '2x1']);
		expect(numbering.at(-1)).toBe('4x8');

		// TMDB S01E06 (first episode of Part 2) becomes S02E01.
		const part2Opener = result.mapped.find(
			(m) => m.tmdb.seasonNumber === 1 && m.tmdb.episodeNumber === 6
		);
		expect(part2Opener).toMatchObject({ seasonNumber: 2, episodeNumber: 1 });
		// TMDB "season 3" (Part 4) becomes season 4 - the issue's duplicate grab.
		const part4 = result.mapped.filter((m) => m.tmdb.seasonNumber === 3);
		expect(new Set(part4.map((m) => m.seasonNumber))).toEqual(new Set([4]));
	});

	it('rejects a pairing whose air dates drift apart', () => {
		// A merged double episode on TMDB: every pair after it is one week off.
		const tmdbEpisodes = Array.from({ length: 10 }, (_, i) =>
			tmdbEp(i + 1, 1, i + 1, `2024-01-${String(1 + i * 7).padStart(2, '0')}`)
		).filter((ep) => ep.airDate! <= '2024-01-31');
		const external: ProviderEpisode[] = Array.from({ length: 5 }, (_, i) => ({
			seasonNumber: 1,
			episodeNumber: i + 1,
			airDate: `2024-01-${String(1 + (i === 0 ? 0 : i + 1) * 7).padStart(2, '0')}`
		})).filter((ep) => ep.airDate <= '2024-01-31');

		const result = mapExternalOrdering(tmdbEpisodes, external, TODAY);
		expect(result).toMatchObject({ ok: false, reason: 'air-dates-disagree' });
	});

	it('tolerates a single date disagreement (timezone, regional premiere)', () => {
		const tmdbEpisodes = lupinTmdb();
		tmdbEpisodes[3] = { ...tmdbEpisodes[3], airDate: '2021-02-01' };
		const result = mapExternalOrdering(tmdbEpisodes, lupinTvmaze(), TODAY);
		expect(result.ok).toBe(true);
	});

	it('continues the last season with TMDB episodes the provider has not listed yet', () => {
		const tmdbEpisodes = [
			...lupinTmdb(),
			tmdbEp(9999, 3, 9, '2027-03-01'),
			tmdbEp(9998, 3, 10, null)
		];
		const result = mapExternalOrdering(tmdbEpisodes, lupinTvmaze(), TODAY);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mapped.at(-2)).toMatchObject({ seasonNumber: 4, episodeNumber: 9 });
		expect(result.mapped.at(-1)).toMatchObject({ seasonNumber: 4, episodeNumber: 10 });
	});

	it('rejects when TMDB has aired episodes the provider does not know', () => {
		const tmdbEpisodes = [...lupinTmdb(), tmdbEp(9999, 3, 9, '2026-10-23')];
		const result = mapExternalOrdering(tmdbEpisodes, lupinTvmaze(), TODAY);
		expect(result).toMatchObject({ ok: false, reason: 'unmatched-aired-episodes' });
	});

	it('ignores provider episodes TMDB has no row for yet', () => {
		const external = [
			...lupinTvmaze(),
			{ seasonNumber: 5, episodeNumber: 1, airDate: '2028-01-01' }
		];
		const result = mapExternalOrdering(lupinTmdb(), external, TODAY);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.mapped).toHaveLength(25);
	});

	it('rejects an empty provider list', () => {
		expect(mapExternalOrdering(lupinTmdb(), [], TODAY)).toMatchObject({
			ok: false,
			reason: 'no-external-episodes'
		});
	});
});

describe('mapExternalOrdering with a show TMDB lists in segments', () => {
	const week = (n: number) => new Date(Date.UTC(2020, 0, 6 + 7 * n)).toISOString().slice(0, 10);
	const WEEKS = 40;

	/** One TMDB season holding every story, three a week. */
	const segments = () =>
		Array.from({ length: WEEKS * 3 }, (_, i) =>
			tmdbEp(5000 + i, 1, i + 1, week(Math.floor(i / 3)))
		);
	/** Two provider seasons of one broadcast a week. */
	const broadcasts = (): ProviderEpisode[] =>
		Array.from({ length: WEEKS }, (_, i) => ({
			seasonNumber: i < 20 ? 1 : 2,
			episodeNumber: (i % 20) + 1,
			airDate: week(i)
		}));

	it('gives every broadcast one row, carried by its first segment', () => {
		const result = mapExternalOrdering(segments(), broadcasts(), TODAY);
		if (!result.ok) throw new Error(result.reason);

		expect(result.mapped).toHaveLength(WEEKS);
		expect(result.mapped[1]).toMatchObject({
			tmdb: { id: 5003 },
			seasonNumber: 1,
			episodeNumber: 2
		});
		expect(result.mapped[20]).toMatchObject({
			tmdb: { id: 5060 },
			seasonNumber: 2,
			episodeNumber: 1
		});
	});

	it('leaves out a date the provider does not list', () => {
		const extra = tmdbEp(9000, 1, 121, '2020-01-08');
		const result = mapExternalOrdering([...segments(), extra], broadcasts(), TODAY);
		if (!result.ok) throw new Error(result.reason);

		expect(result.mapped).toHaveLength(WEEKS);
		expect(result.mapped.some((entry) => entry.tmdb.id === 9000)).toBe(false);
	});

	it('shares the stories of a rare double broadcast between its episodes', () => {
		// Week 4 airs two episodes, week 5 none.
		const external = broadcasts();
		external[5].airDate = external[4].airDate;
		const stories = segments().map((ep) =>
			ep.airDate === week(5) ? { ...ep, airDate: week(4) } : ep
		);
		const result = mapExternalOrdering(stories, external, TODAY);
		if (!result.ok) throw new Error(result.reason);

		expect(result.mapped).toHaveLength(WEEKS);
		expect(result.mapped[4]).toMatchObject({ tmdb: { id: 5012 }, episodeNumber: 5 });
		expect(result.mapped[5]).toMatchObject({ tmdb: { id: 5015 }, episodeNumber: 6 });
	});

	it('rejects when double broadcasts are common', () => {
		const external = broadcasts().map((ep, i) =>
			i % 4 === 1 ? { ...ep, airDate: week(i - 1) } : ep
		);
		expect(mapExternalOrdering(segments(), external, TODAY).ok).toBe(false);
	});

	it('rejects when too many provider dates are unknown to TMDB', () => {
		const external = broadcasts().map((ep, i) =>
			i % 4 === 0 ? { ...ep, airDate: ep.airDate!.replace('2020', '2019') } : ep
		);
		expect(mapExternalOrdering(segments(), external, TODAY).ok).toBe(false);
	});

	it('rejects when the provider covers only part of the show', () => {
		expect(mapExternalOrdering(segments(), broadcasts().slice(0, 20), TODAY).ok).toBe(false);
	});
});

describe('buildExternalOrderingPlan', () => {
	it('keeps TMDB text and specials, and takes season art from the TMDB season', () => {
		const mapping = mapExternalOrdering(lupinTmdb(), lupinTvmaze(), TODAY);
		if (!mapping.ok) throw new Error('expected a mapping');
		const specials = [tmdbEp(500, 0, 1, '2021-01-01')];
		const posters = new Map<number, string | null>([
			[0, '/specials.jpg'],
			[1, '/s1.jpg'],
			[2, '/s2.jpg'],
			[3, '/s3.jpg']
		]);

		const plan = buildExternalOrderingPlan('series-1', mapping.mapped, specials, posters);

		expect(plan.seasons.map((s) => [s.seasonNumber, s.episodeCount, s.posterPath])).toEqual([
			[1, 5, '/s1.jpg'],
			[2, 5, '/s1.jpg'],
			[3, 7, '/s2.jpg'],
			[4, 8, '/s3.jpg'],
			[0, 1, '/specials.jpg']
		]);
		const special = plan.episodes.find((ep) => ep.seasonNumber === 0);
		expect(special).toMatchObject({ tmdbId: 500, episodeNumber: 1, monitored: false });
		const s2e1 = plan.episodes.find((ep) => ep.seasonNumber === 2 && ep.episodeNumber === 1);
		expect(s2e1).toMatchObject({ tmdbId: 1005, title: 'TMDB 1x6', overview: 'Overview 1005' });
	});
});

describe('resolveExternalOrderingPlan', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		const bySeason = new Map<number, TmdbEpisodeRef[]>();
		for (const ep of lupinTmdb()) {
			bySeason.set(ep.seasonNumber, [...(bySeason.get(ep.seasonNumber) ?? []), ep]);
		}
		tmdbMock.getTVShow.mockResolvedValue({
			seasons: [1, 2, 3].map((n) => ({ season_number: n, poster_path: `/s${n}.jpg` }))
		});
		tmdbMock.getSeason.mockImplementation(async (_id: number, seasonNumber: number) => ({
			episodes: (bySeason.get(seasonNumber) ?? []).map((ep) => ({
				id: ep.id,
				season_number: ep.seasonNumber,
				episode_number: ep.episodeNumber,
				name: ep.name,
				overview: ep.overview,
				air_date: ep.airDate,
				runtime: ep.runtime
			}))
		}));
	});

	it('builds a four-season plan for Lupin from TVmaze', async () => {
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue(lupinTvmaze());

		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			source: 'tvmaze',
			ids: { tvmazeId: 50701 },
			today: TODAY
		});

		expect(tvmazeMock.getTvmazeEpisodes).toHaveBeenCalledWith(50701);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.plan.seasons.map((s) => s.seasonNumber)).toEqual([1, 2, 3, 4]);
		expect(result.plan.episodes).toHaveLength(25);
	});

	it('reads TVDB for a tvdb ordering', async () => {
		tvdbMock.isConfigured.mockResolvedValue(true);
		tvdbMock.getSeriesEpisodes.mockResolvedValue(lupinTvmaze());

		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			source: 'tvdb',
			ids: { tvdbId: 375921 },
			today: TODAY
		});

		expect(tvdbMock.getSeriesEpisodes).toHaveBeenCalledWith(375921);
		expect(result.ok).toBe(true);
	});

	it('reports fetch-failed when the provider is unreachable', async () => {
		tvmazeMock.getTvmazeEpisodes.mockRejectedValue(new Error('ECONNRESET'));
		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			source: 'tvmaze',
			ids: { tvmazeId: 50701 }
		});
		expect(result).toEqual({ ok: false, reason: 'fetch-failed' });
	});

	it('reports fetch-failed when a TMDB season cannot be fetched', async () => {
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue(lupinTvmaze());
		tmdbMock.getSeason.mockRejectedValueOnce(new Error('TMDB 500'));
		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			source: 'tvmaze',
			ids: { tvmazeId: 50701 }
		});
		expect(result).toEqual({ ok: false, reason: 'fetch-failed' });
	});

	it('reports external-not-found when the provider has no such show', async () => {
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue(null);
		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			source: 'tvmaze',
			ids: { tvmazeId: 50701 }
		});
		expect(result).toEqual({ ok: false, reason: 'external-not-found' });
	});

	it('reports ordering-mismatch when the numbering cannot be lined up', async () => {
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue(lupinTvmaze().slice(0, 10));
		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			source: 'tvmaze',
			ids: { tvmazeId: 50701 },
			today: TODAY
		});
		expect(result).toEqual({ ok: false, reason: 'ordering-mismatch' });
	});
});

describe('resolveExternalOrderingPlan source lookup', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		tmdbMock.getTVShow.mockResolvedValue({ seasons: [{ season_number: 1, poster_path: null }] });
		tmdbMock.getSeason.mockResolvedValue({
			episodes: [
				{ id: 1, season_number: 1, episode_number: 1, name: 'A', air_date: '2020-01-01' },
				{ id: 2, season_number: 1, episode_number: 2, name: 'B', air_date: '2020-01-08' }
			]
		});
	});
	const twoEpisodes: ProviderEpisode[] = [
		{ seasonNumber: 1, episodeNumber: 1, airDate: '2020-01-01' },
		{ seasonNumber: 1, episodeNumber: 2, airDate: '2020-01-08' }
	];

	it('looks TVmaze up once and hands the id back for the series', async () => {
		tvmazeMock.lookupTvmazeShowId.mockResolvedValue(50701);
		tvmazeMock.getTvmazeEpisodes.mockResolvedValue(twoEpisodes);

		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			source: 'tvmaze',
			ids: { tvdbId: 375921, imdbId: 'tt2531336' },
			today: TODAY
		});

		expect(tvmazeMock.lookupTvmazeShowId).toHaveBeenCalledWith({
			tvdbId: 375921,
			imdbId: 'tt2531336'
		});
		expect(result).toMatchObject({ ok: true, tvmazeId: 50701 });
	});

	it('reads IMDb numbering through OMDb', async () => {
		omdbMock.isOmdbConfigured.mockResolvedValue(true);
		omdbMock.getOmdbEpisodes.mockResolvedValue(twoEpisodes);

		const result = await resolveExternalOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			source: 'imdb',
			ids: { imdbId: 'tt2531336' },
			today: TODAY
		});

		expect(omdbMock.getOmdbEpisodes).toHaveBeenCalledWith('tt2531336');
		expect(result.ok).toBe(true);
	});

	it('treats a missing key as transient and a missing id as not found', async () => {
		omdbMock.isOmdbConfigured.mockResolvedValue(false);
		expect(
			await resolveExternalOrderingPlan({
				seriesId: 's1',
				tmdbId: 1,
				source: 'imdb',
				ids: { imdbId: 'tt2531336' }
			})
		).toEqual({ ok: false, reason: 'fetch-failed' });

		expect(
			await resolveExternalOrderingPlan({ seriesId: 's1', tmdbId: 1, source: 'tvdb', ids: {} })
		).toEqual({ ok: false, reason: 'external-not-found' });
		expect(omdbMock.getOmdbEpisodes).not.toHaveBeenCalled();
	});
});

describe('listExternalOrderings', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('lists every source with why it cannot serve the series', async () => {
		tvmazeMock.lookupTvmazeShowId.mockResolvedValue(50701);
		tvdbMock.isConfigured.mockResolvedValue(false);
		omdbMock.isOmdbConfigured.mockResolvedValue(true);

		const result = await listExternalOrderings({ tvdbId: 375921 });

		expect(result.tvmazeId).toBe(50701);
		expect(result.options).toEqual([
			{ source: 'tvmaze', name: 'TVmaze', available: true },
			{
				source: 'tvdb',
				name: 'TVDB (aired order)',
				available: false,
				unavailableReason: 'not-configured'
			},
			{
				source: 'imdb',
				name: 'IMDb (via OMDb)',
				available: false,
				unavailableReason: 'no-match'
			}
		]);
	});

	it('never throws when TVmaze is unreachable', async () => {
		tvmazeMock.lookupTvmazeShowId.mockRejectedValue(new Error('timeout'));
		tvdbMock.isConfigured.mockResolvedValue(true);
		omdbMock.isOmdbConfigured.mockResolvedValue(true);

		const result = await listExternalOrderings({ tvdbId: 1, imdbId: 'tt1' });

		expect(result.options.map((o) => [o.source, o.available, o.unavailableReason])).toEqual([
			['tvmaze', false, 'unreachable'],
			['tvdb', true, undefined],
			['imdb', true, undefined]
		]);
	});
});
