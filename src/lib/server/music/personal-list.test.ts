import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({
	db: {}
}));

const { assemblePersonalList, DEFAULT_PERSONAL_LIMITS, personalLimitsFor, trackKey } =
	await import('./personal-list.js');
type PersonalListSources = import('./personal-list.js').PersonalListSources;
type OwnedCatalog = import('./personal-list.js').OwnedCatalog;
type ListeningProfile = import('./listening-profile.js').ListeningProfile;
type ListeningArtist = import('./listening-profile.js').ListeningArtist;
type ListeningTrack = import('./listening-profile.js').ListeningTrack;

function artist(
	fields: Partial<ListeningArtist> & Pick<ListeningArtist, 'artistId' | 'name'>
): ListeningArtist {
	return {
		mbid: null,
		genres: [],
		creditedSessions: 1,
		completedTracks: 0,
		lastPlayedAt: null,
		affinity: 0,
		...fields
	};
}

function track(
	fields: Partial<ListeningTrack> & Pick<ListeningTrack, 'trackId' | 'title'>
): ListeningTrack {
	return {
		artistId: 'artist-1',
		artistName: 'Artist',
		artistMbid: null,
		albumId: 'album-1',
		albumTitle: 'Album',
		recordingMbid: null,
		durationSec: 200,
		creditedSessions: 1,
		playCount: 1,
		completed: true,
		confidence: 'high',
		lastPlayedAt: '2026-12-30T00:00:00.000Z',
		...fields
	};
}

function profile(artists: ListeningArtist[], tracks: ListeningTrack[]): ListeningProfile {
	return {
		userId: 'user-1',
		generatedAt: '2026-12-31T00:00:00.000Z',
		totalRows: tracks.length,
		creditedRows: tracks.length,
		ignoredRows: 0,
		creditedSessions: 7,
		artists,
		tracks,
		genres: [],
		genreCoverage: 0,
		coldStart: false
	};
}

function owned(partial: Partial<OwnedCatalog> = {}): OwnedCatalog {
	return {
		artistMbids: new Set<string>(),
		artistNames: new Set<string>(),
		albumMbids: new Set<string>(),
		recordingMbids: new Set<string>(),
		trackKeys: new Set<string>(),
		...partial
	};
}

function sources(partial: Partial<PersonalListSources> = {}): PersonalListSources {
	return {
		owned: owned(),
		similarArtists: new Map(),
		similarRecordings: new Map(),
		recordingReleases: new Map(),
		releaseGroupPopularity: new Map(),
		artistCatalogs: new Map(),
		fallbackSongs: [],
		...partial
	};
}

const limits = { ...DEFAULT_PERSONAL_LIMITS, songs: 5, artists: 5, albums: 5 };

describe('personalLimitsFor', () => {
	it('keeps the default seed counts for the default section sizes', () => {
		const defaults = personalLimitsFor();
		expect(defaults.seedArtists).toBe(3);
		expect(defaults.seedTracks).toBe(3);
	});

	it('scales seed tracks and seed artists with the requested section sizes', () => {
		const scaled = personalLimitsFor({ songLimit: 50, albumLimit: 25 });
		expect(scaled.seedTracks).toBe(5);
		expect(scaled.seedArtists).toBe(7);
	});

	it('caps the seed counts so one request cannot snowball', () => {
		const capped = personalLimitsFor({ songLimit: 200, albumLimit: 200 });
		expect(capped.seedTracks).toBe(12);
		expect(capped.seedArtists).toBe(12);
	});
});

describe('assemblePersonalList - songs', () => {
	const baseProfile = profile(
		[
			artist({ artistId: 'a1', name: 'Daft Punk', mbid: 'seed-a', creditedSessions: 5 }),
			artist({ artistId: 'a2', name: 'Adamo', mbid: 'seed-b', creditedSessions: 2 })
		],
		[
			track({
				trackId: 't1',
				title: 'One More Time',
				artistName: 'Daft Punk',
				artistMbid: 'seed-a',
				recordingMbid: 'rec-1',
				creditedSessions: 5
			}),
			track({
				trackId: 't2',
				title: 'Tombe la neige',
				artistName: 'Adamo',
				artistMbid: 'seed-b',
				recordingMbid: 'rec-2',
				creditedSessions: 2
			})
		]
	);

	it('scores similar recordings, drops owned ones and needs a release', () => {
		const src = sources({
			similarRecordings: new Map([
				[
					'rec-1',
					[
						{
							recordingMbid: 'n1',
							title: 'Neighbour One',
							artistName: 'Unknown Act',
							releaseName: 'From Single',
							releaseMbid: null,
							score: 100
						},
						{
							recordingMbid: 'n2',
							title: 'Neighbour Two',
							artistName: 'Another Act',
							releaseName: null,
							releaseMbid: null,
							score: 50
						},
						{
							recordingMbid: 'n3',
							title: 'Owned Already',
							artistName: 'Owned Act',
							releaseName: null,
							releaseMbid: null,
							score: 80
						},
						{
							recordingMbid: 'n4',
							title: 'No Release',
							artistName: 'Ghost Act',
							releaseName: null,
							releaseMbid: null,
							score: 60
						}
					]
				]
			]),
			recordingReleases: new Map([
				[
					'n1',
					{
						releaseGroupMbid: 'rg-n1',
						releaseName: 'From Single',
						year: 2020,
						albumArtistName: 'Unknown Act'
					}
				],
				[
					'n2',
					{
						releaseGroupMbid: 'rg-n2',
						releaseName: 'Second Album',
						year: 2019,
						albumArtistName: 'Another Act'
					}
				],
				[
					'n3',
					{
						releaseGroupMbid: 'rg-n3',
						releaseName: 'Owned Album',
						year: 2018,
						albumArtistName: 'Owned Act'
					}
				]
			]),
			owned: owned({ recordingMbids: new Set(['n3']) })
		});

		const sections = assemblePersonalList(baseProfile, src, limits);
		expect(sections.songs.map((song) => song.recordingMbid)).toEqual(['n1', 'n2']);
		expect(sections.songs[0]).toMatchObject({
			title: 'Neighbour One',
			artistName: 'Unknown Act',
			releaseGroupMbid: 'rg-n1',
			releaseName: 'From Single',
			year: 2020
		});
		expect(sections.songs[0].score).toBeCloseTo(0.55 + 0.45, 3);
		expect(sections.songs[1].score).toBeCloseTo(0.55 + 0.45 * 0.5 * (1 / Math.sqrt(2)), 3);
		expect(sections.songs[0].reason).toContain('One More Time');
		expect(sections.songs.every((song) => song.title !== 'No Release')).toBe(true);
		expect(sections.songs.every((song) => song.title !== 'Owned Already')).toBe(true);
	});

	it('excludes a recording already in the library by title and artist, and an owned album', () => {
		const src = sources({
			similarRecordings: new Map([
				[
					'rec-1',
					[
						{
							recordingMbid: 'n-dup',
							title: 'Neighbour One',
							artistName: 'Unknown Act',
							releaseName: null,
							releaseMbid: null,
							score: 100
						},
						{
							recordingMbid: 'n-album',
							title: 'Other Song',
							artistName: 'Third Act',
							releaseName: null,
							releaseMbid: null,
							score: 90
						}
					]
				]
			]),
			recordingReleases: new Map([
				[
					'n-album',
					{
						releaseGroupMbid: 'rg-owned',
						releaseName: 'Owned Album',
						year: 2018,
						albumArtistName: 'Third Act'
					}
				]
			]),
			owned: owned({
				trackKeys: new Set([trackKey('Neighbour One', 'Unknown Act')]),
				albumMbids: new Set(['rg-owned'])
			})
		});
		const sections = assemblePersonalList(baseProfile, src, limits);
		expect(sections.songs).toEqual([]);
	});

	it('falls back to recordings by similar artists when Labs has no similar recordings', () => {
		const src = sources({
			fallbackSongs: [
				{
					artistMbid: 'sim-1',
					artistName: 'Kavinsky',
					seedArtistName: 'Daft Punk',
					affinity: 0.7,
					rank: 1,
					recordings: [
						{
							recordingMbid: 'fb-1',
							title: 'Nightcall',
							releaseGroupMbid: 'rg-fb-1',
							releaseName: 'OutRun',
							year: 2013
						},
						{
							recordingMbid: 'fb-owned',
							title: 'Owned Track',
							releaseGroupMbid: 'rg-fb-2',
							releaseName: 'Owned Album',
							year: 2013
						}
					]
				}
			],
			owned: owned({ recordingMbids: new Set(['fb-owned']) })
		});
		const sections = assemblePersonalList(baseProfile, src, limits);
		expect(sections.songs.map((song) => song.recordingMbid)).toEqual(['fb-1']);
		expect(sections.songs[0]).toMatchObject({
			title: 'Nightcall',
			artistName: 'Kavinsky',
			releaseGroupMbid: 'rg-fb-1',
			releaseName: 'OutRun'
		});
		expect(sections.songs[0].score).toBeCloseTo(0.7 * 0.7 + 0.3 * 1, 3);
		expect(sections.songs[0].reason).toContain('similar to Daft Punk (#1 on ListenBrainz)');
	});

	it('prefers Labs similar recordings over the fallback when both exist', () => {
		const src = sources({
			similarRecordings: new Map([
				[
					'rec-1',
					[
						{
							recordingMbid: 'n1',
							title: 'Neighbour One',
							artistName: 'Unknown Act',
							releaseName: null,
							releaseMbid: null,
							score: 100
						}
					]
				]
			]),
			recordingReleases: new Map([
				[
					'n1',
					{
						releaseGroupMbid: 'rg-n1',
						releaseName: 'From Single',
						year: 2020,
						albumArtistName: 'Unknown Act'
					}
				]
			]),
			fallbackSongs: [
				{
					artistMbid: 'sim-1',
					artistName: 'Kavinsky',
					seedArtistName: 'Daft Punk',
					affinity: 0.7,
					rank: 1,
					recordings: [
						{
							recordingMbid: 'fb-1',
							title: 'Nightcall',
							releaseGroupMbid: 'rg-fb-1',
							releaseName: 'OutRun',
							year: 2013
						}
					]
				}
			]
		});
		const sections = assemblePersonalList(baseProfile, src, limits);
		expect(sections.songs.map((song) => song.recordingMbid)).toEqual(['n1']);
	});
});

describe('assemblePersonalList - artists', () => {
	const baseProfile = profile(
		[
			artist({ artistId: 'a1', name: 'Daft Punk', mbid: 'seed-a', creditedSessions: 5 }),
			artist({ artistId: 'a2', name: 'Adamo', mbid: 'seed-b', creditedSessions: 2 })
		],
		[track({ trackId: 't1', title: 'One More Time', recordingMbid: 'rec-1' })]
	);

	it('ranks similar artists outside the library and never outranks a seed', () => {
		const src = sources({
			similarArtists: new Map([
				[
					'seed-a',
					[
						{ mbid: 'seed-a', name: 'Daft Punk', score: 100 },
						{ mbid: 'owned-1', name: 'Owned One', score: 90 },
						{ mbid: 'new-1', name: 'Kavinsky', score: 80 },
						{ mbid: 'seed-b', name: 'Adamo', score: 70 },
						{ mbid: 'owned-name', name: 'Owned Act', score: 60 }
					]
				],
				[
					'seed-b',
					[
						{ mbid: 'new-2', name: 'Charles Aznavour', score: 44 },
						{ mbid: 'new-3', name: 'Françoise Hardy', score: 30 }
					]
				]
			]),
			owned: owned({
				artistMbids: new Set(['owned-1']),
				artistNames: new Set(['owned act'])
			})
		});

		const sections = assemblePersonalList(baseProfile, src, limits);
		expect(sections.artists.map((entry) => entry.name)).toEqual([
			'Charles Aznavour',
			'Kavinsky',
			'Françoise Hardy'
		]);
		expect(sections.artists.map((entry) => entry.mbid)).not.toContain('owned-1');
		expect(sections.artists.map((entry) => entry.mbid)).not.toContain('seed-a');
		expect(sections.artists.map((entry) => entry.mbid)).not.toContain('seed-b');
		expect(sections.artists.map((entry) => entry.mbid)).not.toContain('owned-name');

		const adamoAffinity = Math.log(3) / Math.log(6);
		const byName = new Map(sections.artists.map((entry) => [entry.name, entry]));
		expect(byName.get('Charles Aznavour')?.score).toBeCloseTo(adamoAffinity * 0.85, 3);
		expect(byName.get('Kavinsky')?.score).toBeCloseTo(
			1 * (80 / 100) * (1 / Math.sqrt(3)) * 0.85,
			3
		);
		expect(byName.get('Kavinsky')?.reason).toContain('Similar to Daft Punk');
		expect(byName.get('Kavinsky')?.reason).toContain('#3');
	});
});

describe('assemblePersonalList - albums', () => {
	const baseProfile = profile(
		[
			artist({ artistId: 'a1', name: 'Daft Punk', mbid: 'seed-a', creditedSessions: 5 }),
			artist({ artistId: 'a2', name: 'Adamo', mbid: 'seed-b', creditedSessions: 2 })
		],
		[
			track({
				trackId: 't1',
				title: 'One More Time',
				artistName: 'Daft Punk',
				recordingMbid: 'rec-1',
				creditedSessions: 5
			}),
			track({
				trackId: 't2',
				title: 'Tombe la neige',
				artistName: 'Adamo',
				recordingMbid: 'rec-2',
				creditedSessions: 2
			})
		]
	);

	it('keeps unowned studio albums, ranks by listened, and adds a song album', () => {
		const daft = { mbid: 'seed-a', name: 'Daft Punk' };
		const adamo = { mbid: 'seed-b', name: 'Adamo' };
		const src = sources({
			artistCatalogs: new Map([
				[
					'seed-a',
					[
						{
							mbid: 'rg-1',
							title: 'Discovery',
							primaryType: 'Album',
							secondaryTypes: [],
							firstReleaseDate: '2001-02-26',
							year: 2001,
							artist: daft
						},
						{
							mbid: 'rg-2',
							title: 'Homework Comp',
							primaryType: 'Album',
							secondaryTypes: ['Compilation'],
							firstReleaseDate: '1997-01-20',
							year: 1997,
							artist: daft
						},
						{
							mbid: 'rg-3',
							title: 'Alive 1997',
							primaryType: 'EP',
							secondaryTypes: ['Live'],
							firstReleaseDate: '2001-10-01',
							year: 2001,
							artist: daft
						},
						{
							mbid: 'rg-owned',
							title: 'Owned Album',
							primaryType: 'Album',
							secondaryTypes: [],
							year: 2000,
							artist: daft
						},
						{
							mbid: 'rg-5',
							title: 'Random Access Memories',
							primaryType: 'Album',
							secondaryTypes: [],
							firstReleaseDate: '2013-05-17',
							year: 2013,
							artist: daft
						},
						{
							mbid: 'rg-6',
							title: 'One More Time',
							primaryType: 'Single',
							secondaryTypes: [],
							year: 2000,
							artist: daft
						}
					]
				],
				[
					'seed-b',
					[
						{
							mbid: 'rg-7',
							title: 'Plaisirs',
							primaryType: 'Album',
							secondaryTypes: [],
							firstReleaseDate: '1975-01-01',
							year: 1975,
							artist: adamo
						}
					]
				]
			]),
			releaseGroupPopularity: new Map([
				['rg-1', { listenCount: 1000, userCount: 10 }],
				['rg-5', { listenCount: 100, userCount: 5 }],
				['rg-7', { listenCount: 10, userCount: 1 }]
			]),
			similarRecordings: new Map([
				[
					'rec-1',
					[
						{
							recordingMbid: 'n-top',
							title: 'Owned Top',
							artistName: 'Owned Act',
							releaseName: null,
							releaseMbid: null,
							score: 100
						},
						{
							recordingMbid: 'n-1',
							title: 'Song Album Track',
							artistName: 'Unknown Act',
							releaseName: null,
							releaseMbid: null,
							score: 50
						}
					]
				]
			]),
			recordingReleases: new Map([
				[
					'n-1',
					{
						releaseGroupMbid: 'rg-song',
						releaseName: 'Song Album',
						year: 2020,
						albumArtistName: 'Unknown Act'
					}
				]
			]),
			owned: owned({
				recordingMbids: new Set(['n-top']),
				albumMbids: new Set(['rg-owned'])
			})
		});

		const sections = assemblePersonalList(baseProfile, src, limits);
		expect(sections.albums.map((album) => album.title)).toEqual([
			'Discovery',
			'Random Access Memories',
			'Song Album',
			'Plaisirs'
		]);
		expect(sections.albums.map((album) => album.releaseGroupMbid)).toEqual([
			'rg-1',
			'rg-5',
			'rg-song',
			'rg-7'
		]);
		const byId = new Map(sections.albums.map((album) => [album.releaseGroupMbid, album]));
		expect(byId.get('rg-1')?.score).toBeCloseTo(1, 3);
		expect(byId.get('rg-5')?.score).toBeCloseTo(0.55 + 0.45 * (Math.log(101) / Math.log(1001)), 3);
		expect(byId.get('rg-7')?.score).toBeCloseTo(
			(Math.log(3) / Math.log(6)) * 0.55 + 0.45 * (Math.log(11) / Math.log(1001)),
			3
		);
		expect(byId.get('rg-song')?.score).toBeCloseTo(0.55 + 0.45 * 0.5 * (1 / Math.sqrt(2)), 3);
		expect(byId.get('rg-song')?.reason).toContain('Song Album Track');
		expect(sections.albums.map((album) => album.title)).not.toContain('Homework Comp');
		expect(sections.albums.map((album) => album.title)).not.toContain('Alive 1997');
		expect(sections.albums.map((album) => album.title)).not.toContain('One More Time');
		expect(sections.albums.map((album) => album.title)).not.toContain('Owned Album');
		expect(byId.get('rg-1')?.coverUrl).toContain('rg-1');
		expect(byId.get('rg-1')?.reason).toContain('Daft Punk');
	});

	it('adds unowned albums by similar artists, ranked below the seed own albums', () => {
		const src = sources({
			similarArtistCatalogs: [
				{
					artistMbid: 'sim-1',
					artistName: 'Kavinsky',
					seedArtistName: 'Daft Punk',
					rank: 1,
					affinity: 0.7,
					groups: [
						{
							mbid: 'rg-sim-1',
							title: 'OutRun',
							primaryType: 'Album',
							secondaryTypes: [],
							year: 2013,
							artist: { mbid: 'sim-1', name: 'Kavinsky' }
						},
						{
							mbid: 'rg-sim-owned',
							title: 'Owned Similar',
							primaryType: 'Album',
							secondaryTypes: [],
							year: 2014,
							artist: { mbid: 'sim-1', name: 'Kavinsky' }
						}
					]
				}
			],
			releaseGroupPopularity: new Map([
				['rg-sim-1', { listenCount: 100, userCount: 1 }],
				['rg-sim-owned', { listenCount: 500, userCount: 1 }]
			]),
			owned: owned({ albumMbids: new Set(['rg-sim-owned']) })
		});
		const sections = assemblePersonalList(baseProfile, src, limits);
		const album = sections.albums.find((entry) => entry.releaseGroupMbid === 'rg-sim-1');
		expect(album).toBeDefined();
		expect(album?.artistName).toBe('Kavinsky');
		expect(album?.score).toBeCloseTo(0.85 * (0.55 * 0.7 + 0.45 * 1), 3);
		expect(album?.reason).toContain('similar to Daft Punk (#1 on ListenBrainz');
		expect(sections.albums.map((entry) => entry.releaseGroupMbid)).not.toContain('rg-sim-owned');
	});

	it('caps albums per seed artist and the section', () => {
		const daft = { mbid: 'seed-a', name: 'Daft Punk' };
		const many = Array.from({ length: 6 }, (_, index) => ({
			mbid: `rg-many-${index}`,
			title: `Album ${index}`,
			primaryType: 'Album',
			secondaryTypes: [],
			year: 2000 + index,
			artist: daft
		}));
		const src = sources({
			artistCatalogs: new Map([['seed-a', many]]),
			releaseGroupPopularity: new Map(
				many.map((group, index) => [group.mbid, { listenCount: 1000 - index * 100, userCount: 1 }])
			)
		});
		const sections = assemblePersonalList(baseProfile, src, {
			...DEFAULT_PERSONAL_LIMITS,
			albumsPerSeed: 5,
			albums: 3
		});
		expect(sections.albums).toHaveLength(3);
		expect(sections.albums.map((album) => album.title)).toEqual(['Album 0', 'Album 1', 'Album 2']);
	});

	it('keeps only albumsPerSeed releases per artist', () => {
		const daft = { mbid: 'seed-a', name: 'Daft Punk' };
		const many = Array.from({ length: 4 }, (_, index) => ({
			mbid: `rg-many-${index}`,
			title: `Album ${index}`,
			primaryType: 'Album',
			secondaryTypes: [],
			year: 2000 + index,
			artist: daft
		}));
		const src = sources({
			artistCatalogs: new Map([['seed-a', many]]),
			releaseGroupPopularity: new Map(
				many.map((group, index) => [group.mbid, { listenCount: 1000 - index * 100, userCount: 1 }])
			)
		});
		const sections = assemblePersonalList(baseProfile, src, {
			...DEFAULT_PERSONAL_LIMITS,
			albumsPerSeed: 2,
			albums: 5
		});
		expect(sections.albums.map((album) => album.title)).toEqual(['Album 0', 'Album 1']);
	});
});
