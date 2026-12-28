import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, destroyTestDb } from '../../../test/db-helper.js';
import { eq } from 'drizzle-orm';
import { episodeFiles, episodes, seasons, series, subtitles } from '#lib/server/db/schema.js';
import type { EpisodeGroup, EpisodeGroupSummary } from '#lib/types/tmdb.js';

const testDb = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const tmdbMock = vi.hoisted(() => ({
	getEpisodeGroups: vi.fn(),
	getEpisodeGroup: vi.fn(),
	getSeason: vi.fn()
}));
vi.mock('#lib/server/tmdb.js', () => ({ tmdb: tmdbMock }));

const externalOrderingMock = vi.hoisted(() => ({
	resolveExternalOrderingPlan: vi.fn()
}));
vi.mock('#lib/server/metadata/ordering/external-ordering.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/metadata/ordering/external-ordering.js')>()),
	...externalOrderingMock
}));

const { buildDefaultOrderingPlan, persistEpisodePlan, resolveEpisodeOrderingPlan } =
	await import('./series-episode-plan.js');

function makeSummary(overrides: Partial<EpisodeGroupSummary> = {}): EpisodeGroupSummary {
	return {
		id: 'abc123',
		name: 'Test Group',
		type: 1,
		description: 'A test episode group',
		episode_count: 12,
		group_count: 2,
		network: null,
		...overrides
	};
}

function makeGroupEpisode(
	overrides: Partial<{
		air_date: string;
		episode_number: number;
		id: number;
		name: string;
		order: number;
		season_number: number;
		show_id: number;
	}> = {}
) {
	return {
		air_date: '2020-01-01',
		episode_number: 1,
		id: 1001,
		name: 'Episode 1',
		order: 1,
		season_number: 1,
		show_id: 123,
		...overrides
	};
}

function makeGroup(overrides: Partial<EpisodeGroup> = {}): EpisodeGroup {
	return {
		id: 'abc123',
		name: 'Test Group',
		type: 1,
		description: 'A test episode group',
		episode_count: 12,
		group_count: 2,
		network: null,
		groups: [
			{
				name: 'Group A',
				locked: true,
				episodes: [
					makeGroupEpisode({ id: 1001, episode_number: 1, name: 'Ep 1' }),
					makeGroupEpisode({ id: 1002, episode_number: 2, name: 'Ep 2' })
				]
			},
			{
				name: 'Group B',
				locked: false,
				episodes: [
					makeGroupEpisode({ id: 2001, episode_number: 1, name: 'Ep 1B' }),
					makeGroupEpisode({ id: 2002, episode_number: 2, name: 'Ep 2B' })
				]
			}
		],
		...overrides
	};
}

async function seedSeries(id: string, tmdbId: number): Promise<void> {
	testDb.db
		.insert(series)
		.values({ id, tmdbId, title: 'Show', path: `Show ${id}` })
		.onConflictDoNothing()
		.run();
}

afterAll(() => {
	destroyTestDb(testDb);
});

describe('resolveEpisodeOrderingPlan', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('keeps the current rows when the stored group cannot be fetched (stored-only)', async () => {
		tmdbMock.getEpisodeGroup.mockRejectedValue(new Error('TMDB 404'));

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb_group', groupId: 'g1' },
			selection: 'stored-only'
		});

		expect(result).toEqual({ kind: 'ordering-unavailable' });
		// No silent re-selection: the listing endpoint must never be consulted.
		expect(tmdbMock.getEpisodeGroups).not.toHaveBeenCalled();
	});

	it('falls back to default ordering when the stored group is empty (stored-only)', async () => {
		tmdbMock.getEpisodeGroup.mockResolvedValue(
			makeGroup({ groups: [{ name: 'Empty shell', locked: true, episodes: [] }] })
		);

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb_group', groupId: 'g1' },
			selection: 'stored-only'
		});

		expect(result).toEqual({ kind: 'default-ordering', fallbackReason: 'group-empty' });
	});

	it('stays on default ordering for a default-ordering series (stored-only)', async () => {
		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb' },
			selection: 'stored-only'
		});

		expect(result).toEqual({ kind: 'default-ordering' });
		expect(tmdbMock.getEpisodeGroups).not.toHaveBeenCalled();
	});

	it('returns the stored plan when the group resolves with usable data', async () => {
		tmdbMock.getEpisodeGroup.mockResolvedValue(makeGroup());

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb_group', groupId: 'g1' },
			selection: 'stored-only'
		});

		expect(result).toEqual({
			kind: 'alternate-ordering',
			ordering: { source: 'tmdb_group', groupId: 'g1' },
			plan: expect.objectContaining({
				seasons: expect.any(Array),
				episodes: expect.any(Array)
			})
		});
	});

	it('auto-selects a populated group over an empty higher-priority one (add)', async () => {
		tmdbMock.getEpisodeGroups.mockResolvedValue({
			results: [
				makeSummary({ id: 'empty-t1', type: 1, episode_count: 0 }),
				makeSummary({ id: 'full-t4', type: 4, episode_count: 500 })
			]
		});
		tmdbMock.getEpisodeGroup.mockResolvedValue(makeGroup({ id: 'full-t4' }));

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb' },
			selection: 'auto'
		});

		expect(result).toMatchObject({
			kind: 'alternate-ordering',
			ordering: { source: 'tmdb_group', groupId: 'full-t4' }
		});
	});

	it('falls back to default ordering when nothing suitable exists (add)', async () => {
		tmdbMock.getEpisodeGroups.mockResolvedValue({ results: [] });

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb' },
			selection: 'auto'
		});

		expect(result).toEqual({ kind: 'default-ordering', fallbackReason: 'no-suitable-group' });
	});

	describe('a group picked on add and the default listing', () => {
		/** A group of two seasons: three regular episodes and one special. */
		const group = makeGroup({
			id: 'recut',
			groups: [
				{
					name: 'Part 1',
					locked: true,
					episodes: [
						makeGroupEpisode({ id: 1001, season_number: 1, episode_number: 1 }),
						makeGroupEpisode({ id: 1002, season_number: 1, episode_number: 2 })
					]
				},
				{
					name: 'Part 2',
					locked: true,
					episodes: [
						makeGroupEpisode({ id: 2001, season_number: 2, episode_number: 1 }),
						makeGroupEpisode({ id: 9001, season_number: 0, episode_number: 1 })
					]
				}
			]
		});
		const add = (defaultEpisodeCount?: number) =>
			resolveEpisodeOrderingPlan({
				seriesId: 's1',
				tmdbId: 1,
				stored: { source: 'tmdb' },
				selection: 'auto',
				defaultEpisodeCount
			});

		beforeEach(() => {
			tmdbMock.getEpisodeGroups.mockResolvedValue({
				results: [makeSummary({ id: 'recut', type: 4, episode_count: 4 })]
			});
			tmdbMock.getEpisodeGroup.mockResolvedValue(group);
		});

		it('takes a group that holds every regular episode of the listing', async () => {
			expect(await add(3)).toMatchObject({
				kind: 'alternate-ordering',
				ordering: { source: 'tmdb_group', groupId: 'recut' }
			});
		});

		it('leaves a group that stops short of the listing', async () => {
			expect(await add(5)).toEqual({
				kind: 'default-ordering',
				fallbackReason: 'group-incomplete'
			});
		});

		it('does not count a special of the group as a regular episode', async () => {
			// Four episodes in the group, four regular ones in the listing: the
			// sizes agree, but one of the four is a special.
			expect(await add(4)).toEqual({
				kind: 'default-ordering',
				fallbackReason: 'group-incomplete'
			});
		});

		it('takes the group when the size of the listing is not given', async () => {
			expect(await add()).toMatchObject({ kind: 'alternate-ordering' });
		});
	});

	it('picks no group for a caller that brings the numbers along (add)', async () => {
		tmdbMock.getEpisodeGroups.mockResolvedValue({
			results: [makeSummary({ id: 'full-t4', type: 4, episode_count: 500 })]
		});
		tmdbMock.getEpisodeGroup.mockResolvedValue(makeGroup({ id: 'full-t4' }));

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb' },
			selection: 'auto',
			allowEpisodeGroup: false
		});

		expect(result).toEqual({ kind: 'default-ordering' });
		expect(tmdbMock.getEpisodeGroups).not.toHaveBeenCalled();
	});

	it('re-selects when the stored group vanished mid-add (auto)', async () => {
		tmdbMock.getEpisodeGroup.mockRejectedValue(new Error('TMDB 404'));
		tmdbMock.getEpisodeGroups.mockResolvedValue({ results: [] });

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 1,
			stored: { source: 'tmdb_group', groupId: 'dead-group' },
			selection: 'auto'
		});

		expect(result).toEqual({ kind: 'default-ordering', fallbackReason: 'no-suitable-group' });
	});
});

describe('resolveEpisodeOrderingPlan with external orderings', () => {
	const externalPlan = {
		seasons: [{ seriesId: 's1', seasonNumber: 1, name: 'Season 1' }],
		episodes: [{ seriesId: 's1', tmdbId: 1, seasonNumber: 1, episodeNumber: 1 }]
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('rebuilds a stored TVmaze ordering without touching TMDB groups', async () => {
		externalOrderingMock.resolveExternalOrderingPlan.mockResolvedValue({
			ok: true,
			plan: externalPlan
		});

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			stored: { source: 'tvmaze' },
			selection: 'stored-only',
			language: 'fr-FR'
		});

		expect(result).toEqual({
			kind: 'alternate-ordering',
			ordering: { source: 'tvmaze' },
			plan: externalPlan
		});
		expect(externalOrderingMock.resolveExternalOrderingPlan).toHaveBeenCalledWith(
			expect.objectContaining({ tmdbId: 96677, source: 'tvmaze', language: 'fr-FR' })
		);
		expect(tmdbMock.getEpisodeGroup).not.toHaveBeenCalled();
	});

	it.each(['fetch-failed', 'ordering-mismatch'] as const)(
		'keeps the current numbering on refresh when the stored ordering reports %s',
		async (reason) => {
			externalOrderingMock.resolveExternalOrderingPlan.mockResolvedValue({ ok: false, reason });

			const result = await resolveEpisodeOrderingPlan({
				seriesId: 's1',
				tmdbId: 96677,
				stored: { source: 'tvmaze' },
				selection: 'stored-only'
			});

			expect(result).toEqual({ kind: 'ordering-unavailable' });
		}
	);

	it('falls back to default ordering when the provider no longer knows the show', async () => {
		externalOrderingMock.resolveExternalOrderingPlan.mockResolvedValue({
			ok: false,
			reason: 'external-not-found'
		});

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			stored: { source: 'tvdb' },
			selection: 'stored-only'
		});

		expect(result).toEqual({ kind: 'default-ordering', fallbackReason: 'external-not-found' });
	});

	it("applies the library's TVmaze default when a series is added", async () => {
		externalOrderingMock.resolveExternalOrderingPlan.mockResolvedValue({
			ok: true,
			plan: externalPlan,
			tvmazeId: 50701
		});

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			stored: { source: 'tmdb' },
			selection: 'auto',
			preferredOrdering: 'tvmaze',
			externalIds: { tvdbId: 375921, imdbId: 'tt2531336' }
		});

		expect(externalOrderingMock.resolveExternalOrderingPlan).toHaveBeenCalledWith(
			expect.objectContaining({
				source: 'tvmaze',
				ids: { tvdbId: 375921, imdbId: 'tt2531336' }
			})
		);
		expect(result).toMatchObject({
			kind: 'alternate-ordering',
			ordering: { source: 'tvmaze' },
			tvmazeId: 50701
		});
		expect(tmdbMock.getEpisodeGroups).not.toHaveBeenCalled();
	});

	it('uses the TMDB auto-selection when the library default cannot serve the series', async () => {
		externalOrderingMock.resolveExternalOrderingPlan.mockResolvedValue({
			ok: false,
			reason: 'ordering-mismatch'
		});
		tmdbMock.getEpisodeGroups.mockResolvedValue({ results: [] });

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			stored: { source: 'tmdb' },
			selection: 'auto',
			preferredOrdering: 'tvdb',
			externalIds: { tvdbId: 375921 }
		});

		expect(result).toEqual({ kind: 'default-ordering', fallbackReason: 'no-suitable-group' });
		expect(tmdbMock.getEpisodeGroups).toHaveBeenCalled();
	});

	it("applies the library's TVmaze default also where no group may be picked", async () => {
		externalOrderingMock.resolveExternalOrderingPlan.mockResolvedValue({
			ok: true,
			plan: externalPlan
		});

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			stored: { source: 'tmdb' },
			selection: 'auto',
			preferredOrdering: 'tvmaze',
			allowEpisodeGroup: false
		});

		expect(result).toMatchObject({ kind: 'alternate-ordering', ordering: { source: 'tvmaze' } });
	});

	it('picks no group where the library default cannot serve the series and none may be picked', async () => {
		externalOrderingMock.resolveExternalOrderingPlan.mockResolvedValue({
			ok: false,
			reason: 'ordering-mismatch'
		});

		const result = await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			stored: { source: 'tmdb' },
			selection: 'auto',
			preferredOrdering: 'tvmaze',
			allowEpisodeGroup: false
		});

		expect(result).toEqual({ kind: 'default-ordering' });
		expect(tmdbMock.getEpisodeGroups).not.toHaveBeenCalled();
	});

	it('never consults external providers for a TMDB-default library', async () => {
		tmdbMock.getEpisodeGroups.mockResolvedValue({ results: [] });

		await resolveEpisodeOrderingPlan({
			seriesId: 's1',
			tmdbId: 96677,
			stored: { source: 'tmdb' },
			selection: 'auto',
			preferredOrdering: 'tmdb'
		});

		expect(externalOrderingMock.resolveExternalOrderingPlan).not.toHaveBeenCalled();
	});
});

describe('buildDefaultOrderingPlan', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('creates failed seasons as rows and reports them instead of failing silently', async () => {
		tmdbMock.getSeason.mockImplementation((_tvId: number, seasonNumber: number) =>
			seasonNumber === 1
				? Promise.resolve({
						episodes: [
							{
								id: 10,
								season_number: 1,
								episode_number: 1,
								name: 'Pilot',
								overview: '',
								air_date: '2020-01-01',
								runtime: 42
							}
						]
					})
				: Promise.reject(new Error('TMDB down'))
		);

		const { plan, failedSeasonNumbers } = await buildDefaultOrderingPlan({
			seriesId: 's1',
			seasonsSummary: [
				{ season_number: 1, name: 'Season 1', episode_count: 1 },
				{ season_number: 2, name: 'Season 2', episode_count: 5 }
			],
			fetchSeason: (seasonNumber) => tmdbMock.getSeason(1, seasonNumber),
			assignSeasonMonitored: (_seasonNumber, isSpecials) => !isSpecials,
			assignEpisodeMonitored: ({ seasonMonitored }) => seasonMonitored
		});

		expect(failedSeasonNumbers).toEqual([2]);
		expect(plan.seasons.map((s) => s.seasonNumber)).toEqual([1, 2]);
		expect(plan.episodes).toHaveLength(1);
		expect(plan.episodes[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 1, title: 'Pilot' });
	});
});

describe('persistEpisodePlan', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		await seedSeries('s1', 101);
	});

	it('wipes and rebuilds atomically, linking episodes to seasons', async () => {
		// Pre-existing rows that must disappear with the wipe.
		testDb.db
			.insert(seasons)
			.values({ seriesId: 's1', seasonNumber: 9, name: 'Old', monitored: false, episodeCount: 0 })
			.run();

		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						name: 'Season 1',
						monitored: true,
						episodeCount: 1,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 1,
						title: 'Pilot',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);

		const seasonRows = testDb.db.select().from(seasons).where(eq(seasons.seriesId, 's1')).all();
		expect(seasonRows.map((s) => s.seasonNumber)).toEqual([1]);

		const episodeRows = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		expect(episodeRows).toHaveLength(1);
		expect(episodeRows[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 1, title: 'Pilot' });
		expect(episodeRows[0].seasonId).toBe(seasonRows[0].id);
	});

	it('keeps episode rows (and everything attached to them) when a scheme renumbers', () => {
		// A wipe rebuild recreates every episode row with a new UUID; the
		// episode_files JSON, subtitles, monitoring history and per-episode
		// overrides all reference that UUID. A group change renumbers the same
		// TMDB episodes, so the rows must be updated, not recreated.
		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						name: 'Season 1',
						monitored: true,
						episodeCount: 2,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 1,
						tmdbId: 5001,
						title: 'One',
						monitored: true,
						hasFile: false
					},
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 2,
						tmdbId: 5002,
						title: 'Two',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);

		const firstRows = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		const firstByTmdbId = new Map(firstRows.map((episode) => [episode.tmdbId, episode.id]));
		testDb.db
			.insert(episodeFiles)
			.values({
				seriesId: 's1',
				seasonNumber: 1,
				episodeIds: [firstByTmdbId.get(5001)!, firstByTmdbId.get(5002)!],
				relativePath: 'Season 01/Show - s01e01-e02.mkv'
			})
			.run();
		testDb.db
			.insert(episodeFiles)
			.values({
				seriesId: 's1',
				seasonNumber: 1,
				episodeIds: [firstByTmdbId.get(5002)!],
				relativePath: 'Season 01/Show - s01e02.mkv'
			})
			.run();
		// Children and per-episode state that a rebuild used to destroy.
		testDb.db
			.insert(subtitles)
			.values({
				episodeId: firstByTmdbId.get(5001)!,
				relativePath: 'Season 01/Show - s01e01.en.srt',
				language: 'en',
				format: 'srt'
			})
			.run();
		testDb.db
			.update(episodes)
			.set({ autoSearchPaused: true, wantsSubtitlesOverride: true, hasFile: true })
			.where(eq(episodes.id, firstByTmdbId.get(5001)!))
			.run();

		// Same two TMDB episodes; the group moves 5001 into season 2 and drops 5002.
		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 2,
						name: 'Season 2',
						monitored: true,
						episodeCount: 1,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 2,
						episodeNumber: 1,
						tmdbId: 5001,
						title: 'One',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);

		const rebuiltRows = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		expect(rebuiltRows).toHaveLength(1);
		const kept = rebuiltRows[0];
		// Identity and state survive; only the numbering changed.
		expect(kept.id).toBe(firstByTmdbId.get(5001));
		expect(kept.tmdbId).toBe(5001);
		expect(kept.seasonNumber).toBe(2);
		expect(kept.episodeNumber).toBe(1);
		expect(kept.hasFile).toBe(true);
		expect(kept.autoSearchPaused).toBe(true);
		expect(kept.wantsSubtitlesOverride).toBe(true);
		expect(kept.seasonId).not.toBeNull();
		expect(kept.seasonId).toBe(
			testDb.db.select().from(seasons).where(eq(seasons.seriesId, 's1')).all()[0].id
		);

		const subtitleRows = testDb.db
			.select()
			.from(subtitles)
			.where(eq(subtitles.episodeId, kept.id))
			.all();
		expect(subtitleRows).toHaveLength(1);

		const links = testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, 's1'))
			.all();
		const keptLink = links.find((link) => link.relativePath === 'Season 01/Show - s01e01-e02.mkv');
		const droppedLink = links.find((link) => link.relativePath === 'Season 01/Show - s01e02.mkv');

		// The file whose episode survived keeps pointing at the same row; the
		// id the scheme dropped is pruned instead of dangling forever.
		expect(keptLink?.episodeIds).toEqual([kept.id]);
		expect(droppedLink?.episodeIds).toEqual([]);
	});

	it('keeps a season TMDB could not serve instead of deleting its episodes', () => {
		// A transient TMDB failure makes the plan cover only the seasons that
		// answered. Deleting the rest would take the files, subtitles and
		// per-episode state of those seasons with it.
		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						name: 'Season 1',
						monitored: true,
						episodeCount: 1,
						episodeFileCount: 0
					},
					{
						seriesId: 's1',
						seasonNumber: 2,
						name: 'Season 2',
						monitored: true,
						episodeCount: 1,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 1,
						tmdbId: 8101,
						title: 'One',
						monitored: true,
						hasFile: false
					},
					{
						seriesId: 's1',
						seasonNumber: 2,
						episodeNumber: 1,
						tmdbId: 8201,
						title: 'Two',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);

		const seeded = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		const seasonTwoEpisode = seeded.find((episode) => episode.seasonNumber === 2)!;
		testDb.db
			.insert(episodeFiles)
			.values({
				seriesId: 's1',
				seasonNumber: 2,
				episodeIds: [seasonTwoEpisode.id],
				relativePath: 'Season 02/Show - s02e01.mkv'
			})
			.run();

		// Season 2's episode list failed to fetch: the plan has season 1 only.
		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						name: 'Season 1',
						monitored: true,
						episodeCount: 1,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 1,
						tmdbId: 8101,
						title: 'One',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true, preserveSeasonNumbers: [2] }
		);

		const after = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		expect(after.map((episode) => episode.tmdbId).sort()).toEqual([8101, 8201]);
		expect(after.find((episode) => episode.tmdbId === 8201)?.id).toBe(seasonTwoEpisode.id);

		const link = testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.relativePath, 'Season 02/Show - s02e01.mkv'))
			.all();
		expect(link).toHaveLength(1);
		expect(link[0].episodeIds).toEqual([seasonTwoEpisode.id]);

		// Without the guard the same plan deletes the season and its file link.
		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						name: 'Season 1',
						monitored: true,
						episodeCount: 1,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 1,
						tmdbId: 8101,
						title: 'One',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);
		const withoutGuard = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		expect(withoutGuard.map((episode) => episode.tmdbId)).toEqual([8101]);
		const prunedLink = testDb.db
			.select()
			.from(episodeFiles)
			.where(eq(episodeFiles.relativePath, 'Season 02/Show - s02e01.mkv'))
			.all();
		expect(prunedLink[0].episodeIds).toEqual([]);
	});

	it('survives a numbering swap between two episodes', () => {
		// The realistic collision: a group hands S01E02's row the key S01E01
		// while the current S01E01 has not moved yet.
		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						name: 'Season 1',
						monitored: true,
						episodeCount: 2,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 1,
						tmdbId: 7001,
						title: 'One',
						monitored: true,
						hasFile: false
					},
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 2,
						tmdbId: 7002,
						title: 'Two',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);

		const before = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		const idByTmdbId = new Map(before.map((episode) => [episode.tmdbId, episode.id]));

		persistEpisodePlan(
			's1',
			{
				seasons: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						name: 'Season 1',
						monitored: true,
						episodeCount: 2,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 2,
						tmdbId: 7001,
						title: 'One',
						monitored: true,
						hasFile: false
					},
					{
						seriesId: 's1',
						seasonNumber: 1,
						episodeNumber: 1,
						tmdbId: 7002,
						title: 'Two',
						monitored: true,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);

		const after = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's1')).all();
		expect(after).toHaveLength(2);
		const one = after.find((episode) => episode.tmdbId === 7001);
		const two = after.find((episode) => episode.tmdbId === 7002);
		expect(one?.id).toBe(idByTmdbId.get(7001));
		expect(one?.episodeNumber).toBe(2);
		expect(two?.id).toBe(idByTmdbId.get(7002));
		expect(two?.episodeNumber).toBe(1);
	});

	it('survives duplicate keys inside one plan via onConflictDoNothing', async () => {
		await seedSeries('s2', 102);
		persistEpisodePlan(
			's2',
			{
				seasons: [
					{
						seriesId: 's2',
						seasonNumber: 0,
						name: 'Specials',
						monitored: false,
						episodeCount: 2,
						episodeFileCount: 0
					}
				],
				episodes: [
					{
						seriesId: 's2',
						seasonNumber: 0,
						episodeNumber: 1,
						title: 'First',
						monitored: false,
						hasFile: false
					},
					{
						seriesId: 's2',
						seasonNumber: 0,
						episodeNumber: 1,
						title: 'Duplicate key',
						monitored: false,
						hasFile: false
					}
				]
			},
			{ wipe: true }
		);

		const episodeRows = testDb.db.select().from(episodes).where(eq(episodes.seriesId, 's2')).all();
		expect(episodeRows).toHaveLength(1);
		expect(episodeRows[0].title).toBe('First');
	});

	it.each([
		['add (wipe: false)', false, 's3', 103],
		['rebuild (wipe: true)', true, 's4', 104]
	] as const)(
		'persists more episodes than fit in one SQLite statement: %s',
		async (_label, wipe, seriesId, seriesTmdbId) => {
			// Daily shows (talk shows, soaps) run to thousands of episodes; a single
			// multi-row INSERT for all of them exceeds SQLite's bound-variable limit
			// ("too many SQL variables").
			await seedSeries(seriesId, seriesTmdbId);
			const seasonCount = 20;
			const episodesPerSeason = 200;
			persistEpisodePlan(
				seriesId,
				{
					seasons: Array.from({ length: seasonCount }, (_, i) => ({
						seriesId,
						seasonNumber: i + 1,
						name: `Season ${i + 1}`,
						monitored: true,
						episodeCount: episodesPerSeason,
						episodeFileCount: 0
					})),
					episodes: Array.from({ length: seasonCount * episodesPerSeason }, (_, i) => ({
						seriesId,
						tmdbId: 500_000 + i,
						seasonNumber: Math.floor(i / episodesPerSeason) + 1,
						episodeNumber: (i % episodesPerSeason) + 1,
						title: `Episode ${i + 1}`,
						overview: 'Overview',
						airDate: '2020-01-01',
						runtime: 45,
						monitored: true,
						hasFile: false
					}))
				},
				{ wipe }
			);

			const episodeRows = testDb.db
				.select()
				.from(episodes)
				.where(eq(episodes.seriesId, seriesId))
				.all();
			expect(episodeRows).toHaveLength(seasonCount * episodesPerSeason);
			expect(episodeRows.every((ep) => ep.seasonId !== null)).toBe(true);
		}
	);
});
