/**
 * What Seerr 3.5.2 sent to `/api/radarr` and `/api/sonarr`, recorded from the
 * official image while titles were requested, followed and removed in it.
 *
 * As sent, with these exceptions: ids that Cinephage gives out are placeholders
 * in braces, folders are renamed, texts and images Seerr only hands back are
 * emptied, and the API key, sent as `?apikey=`, is left out.
 */

export interface RecordedRequest {
	method: 'GET' | 'POST' | 'PUT' | 'DELETE';
	path: string;
	body?: Record<string, unknown>;
}

export const seerrRequests = {
	connect: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/system/status'
		},
		{
			method: 'GET',
			path: '/api/radarr/api/v3/qualityProfile'
		},
		{
			method: 'GET',
			path: '/api/radarr/api/v3/rootfolder'
		},
		{
			method: 'GET',
			path: '/api/radarr/api/v3/tag'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/system/status'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/qualityProfile'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/rootfolder'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/tag'
		}
	],
	movieRequest: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/lookup?term=tmdb:10331'
		},
		{
			method: 'POST',
			path: '/api/radarr/api/v3/movie',
			body: {
				title: 'Night of the Living Dead',
				qualityProfileId: '{profile}',
				profileId: '{profile}',
				titleSlug: '10331',
				minimumAvailability: 'released',
				tmdbId: 10331,
				year: 1968,
				rootFolderPath: '/movies',
				monitored: true,
				tags: [],
				addOptions: {
					searchForMovie: true
				}
			}
		}
	],
	seriesRequest: [
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series/lookup?term=tvdb:79216'
		},
		{
			method: 'POST',
			path: '/api/sonarr/api/v3/series',
			body: {
				tvdbId: 79216,
				title: 'The IT Crowd',
				qualityProfileId: '{profile}',
				seasons: [
					{
						seasonNumber: 0,
						monitored: false
					},
					{
						seasonNumber: 1,
						monitored: true
					},
					{
						seasonNumber: 2,
						monitored: false
					},
					{
						seasonNumber: 3,
						monitored: false
					},
					{
						seasonNumber: 4,
						monitored: false
					}
				],
				tags: [],
				seasonFolder: true,
				monitored: true,
				monitorNewItems: 'all',
				rootFolderPath: '/tv',
				seriesType: 'standard',
				addOptions: {
					ignoreEpisodesWithFiles: true,
					searchForMissingEpisodes: true
				}
			}
		}
	],
	furtherSeason: [
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series/lookup?term=tvdb:79216'
		},
		{
			method: 'PUT',
			path: '/api/sonarr/api/v3/series',
			body: {
				id: '{media}',
				title: 'The IT Crowd',
				alternateTitles: [],
				sortTitle: 'theitcrowd',
				status: 'ended',
				ended: true,
				overview: '',
				nextAiring: null,
				previousAiring: null,
				network: 'Channel 4',
				images: [],
				originalLanguage: {
					id: 1,
					name: 'English'
				},
				remotePoster: null,
				seasons: [
					{
						seasonNumber: 0,
						monitored: false,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 0,
							totalEpisodeCount: 25,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					},
					{
						seasonNumber: 1,
						monitored: true,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 6,
							totalEpisodeCount: 6,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					},
					{
						seasonNumber: 2,
						monitored: true,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 0,
							totalEpisodeCount: 6,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					},
					{
						seasonNumber: 3,
						monitored: false,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 0,
							totalEpisodeCount: 6,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					},
					{
						seasonNumber: 4,
						monitored: false,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 0,
							totalEpisodeCount: 6,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					}
				],
				year: 2006,
				path: 'The IT Crowd (2006) {tvdb-79216}',
				qualityProfileId: '{profile}',
				seasonFolder: true,
				monitored: true,
				monitorNewItems: 'all',
				useSceneNumbering: false,
				runtime: 0,
				tvdbId: 79216,
				tvRageId: 0,
				tvMazeId: 0,
				tmdbId: 2490,
				firstAired: null,
				lastAired: null,
				seriesType: 'standard',
				cleanTitle: 'theitcrowd',
				imdbId: null,
				titleSlug: '2490',
				rootFolderPath: '/tv',
				folder: 'The IT Crowd (2006) {tvdb-79216}',
				certification: null,
				genres: ['Comedy'],
				tags: [],
				added: '2026-12-30T16:02:22.560Z',
				ratings: {},
				statistics: {
					seasonCount: 5,
					episodeFileCount: 0,
					episodeCount: 6,
					totalEpisodeCount: 49,
					sizeOnDisk: 0,
					releaseGroups: [],
					percentOfEpisodes: 0
				},
				episodesChanged: false,
				languageProfileId: 1
			}
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/episode?seriesId={media}'
		},
		{
			method: 'POST',
			path: '/api/sonarr/api/v3/command',
			body: {
				name: 'MissingEpisodeSearch',
				seriesId: '{media}'
			}
		}
	],
	downloads: [
		{
			method: 'POST',
			path: '/api/radarr/api/v3/command',
			body: {
				name: 'RefreshMonitoredDownloads'
			}
		},
		{
			method: 'POST',
			path: '/api/sonarr/api/v3/command',
			body: {
				name: 'RefreshMonitoredDownloads'
			}
		},
		{
			method: 'GET',
			path: '/api/radarr/api/v3/queue?includeEpisode=true'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/queue?includeEpisode=true'
		}
	],
	scan: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series'
		}
	],
	unmonitoredMovie: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/lookup?term=tmdb:961'
		},
		{
			method: 'PUT',
			path: '/api/radarr/api/v3/movie',
			body: {
				id: '{media}',
				title: 'The General',
				originalTitle: 'The General',
				originalLanguage: {
					id: 1,
					name: 'English'
				},
				alternateTitles: [],
				secondaryYear: null,
				secondaryYearSourceId: 0,
				sortTitle: 'thegeneral',
				sizeOnDisk: 0,
				status: 'released',
				overview: '',
				inCinemas: '1926-12-25',
				physicalRelease: null,
				digitalRelease: null,
				releaseDate: '1926-12-25',
				physicalReleaseNote: null,
				images: [],
				website: null,
				remotePoster: null,
				year: 1926,
				youTubeTrailerId: null,
				studio: null,
				path: 'The General (1926) {tmdb-961}',
				qualityProfileId: '{profile}',
				hasFile: false,
				movieFileId: 0,
				monitored: true,
				minimumAvailability: 'released',
				isAvailable: true,
				folderName: 'The General (1926) {tmdb-961}',
				runtime: 79,
				cleanTitle: 'thegeneral',
				imdbId: null,
				tmdbId: 961,
				titleSlug: '961',
				rootFolderPath: '/movies',
				folder: 'The General (1926) {tmdb-961}',
				certification: null,
				genres: ['Comedy', 'War', 'Romance', 'Action', 'Adventure'],
				keywords: [],
				tags: [],
				added: '2026-12-30T16:02:35.308Z',
				ratings: {},
				popularity: 0,
				lastSearchTime: null,
				statistics: {
					movieFileCount: 0,
					sizeOnDisk: 0,
					releaseGroups: []
				},
				profileId: '{profile}',
				addOptions: {
					searchForMovie: true
				}
			}
		},
		{
			method: 'POST',
			path: '/api/radarr/api/v3/command',
			body: {
				name: 'MoviesSearch',
				movieIds: ['{media}']
			}
		}
	],
	unmonitoredEpisodes: [
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series/lookup?term=tvdb:79216'
		},
		{
			method: 'PUT',
			path: '/api/sonarr/api/v3/series',
			body: {
				id: '{media}',
				title: 'The IT Crowd',
				alternateTitles: [],
				sortTitle: 'theitcrowd',
				status: 'ended',
				ended: true,
				overview: '',
				nextAiring: null,
				previousAiring: null,
				network: 'Channel 4',
				images: [],
				originalLanguage: {
					id: 1,
					name: 'English'
				},
				remotePoster: null,
				seasons: [
					{
						seasonNumber: 0,
						monitored: false,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 0,
							totalEpisodeCount: 25,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					},
					{
						seasonNumber: 1,
						monitored: true,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 6,
							episodeCount: 6,
							totalEpisodeCount: 6,
							sizeOnDisk: 6,
							releaseGroups: [],
							percentOfEpisodes: 100
						},
						images: []
					},
					{
						seasonNumber: 2,
						monitored: true,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 6,
							totalEpisodeCount: 6,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					},
					{
						seasonNumber: 3,
						monitored: true,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 4,
							totalEpisodeCount: 6,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					},
					{
						seasonNumber: 4,
						monitored: false,
						statistics: {
							nextAiring: null,
							previousAiring: null,
							episodeFileCount: 0,
							episodeCount: 0,
							totalEpisodeCount: 6,
							sizeOnDisk: 0,
							releaseGroups: [],
							percentOfEpisodes: 0
						},
						images: []
					}
				],
				year: 2006,
				path: 'The IT Crowd (2006) {tvdb-79216}',
				qualityProfileId: '{profile}',
				seasonFolder: true,
				monitored: true,
				monitorNewItems: 'all',
				useSceneNumbering: false,
				runtime: 0,
				tvdbId: 79216,
				tvRageId: 0,
				tvMazeId: 0,
				tmdbId: 2490,
				firstAired: null,
				lastAired: null,
				seriesType: 'standard',
				cleanTitle: 'theitcrowd',
				imdbId: null,
				titleSlug: '2490',
				rootFolderPath: '/tv',
				folder: 'The IT Crowd (2006) {tvdb-79216}',
				certification: null,
				genres: ['Comedy'],
				tags: [],
				added: '2026-12-30T16:02:22.560Z',
				ratings: {},
				statistics: {
					seasonCount: 5,
					episodeFileCount: 6,
					episodeCount: 16,
					totalEpisodeCount: 49,
					sizeOnDisk: 6,
					releaseGroups: [],
					percentOfEpisodes: 12.244897959183673
				},
				episodesChanged: false,
				languageProfileId: 1
			}
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/episode?seriesId={media}'
		},
		{
			method: 'PUT',
			path: '/api/sonarr/api/v3/episode/monitor',
			body: {
				episodeIds: '{episodes}',
				monitored: true
			}
		},
		{
			method: 'POST',
			path: '/api/sonarr/api/v3/command',
			body: {
				name: 'MissingEpisodeSearch',
				seriesId: '{media}'
			}
		}
	],
	chosenProfileAndFolder: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/lookup?term=tmdb:19'
		},
		{
			method: 'POST',
			path: '/api/radarr/api/v3/movie',
			body: {
				title: 'Metropolis',
				qualityProfileId: '{profile}',
				profileId: '{profile}',
				titleSlug: '19',
				minimumAvailability: 'released',
				tmdbId: 19,
				year: 1927,
				rootFolderPath: '/movies-2',
				monitored: true,
				tags: [],
				addOptions: {
					searchForMovie: true
				}
			}
		}
	],
	animeRequest: [
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series/lookup?term=tvdb:76885'
		},
		{
			method: 'POST',
			path: '/api/sonarr/api/v3/series',
			body: {
				tvdbId: 76885,
				title: 'Cowboy Bebop',
				qualityProfileId: '{profile}',
				seasons: [
					{
						seasonNumber: 0,
						monitored: false
					},
					{
						seasonNumber: 1,
						monitored: true
					}
				],
				tags: [],
				seasonFolder: true,
				monitored: true,
				monitorNewItems: 'all',
				rootFolderPath: '/tv',
				seriesType: 'anime',
				addOptions: {
					ignoreEpisodesWithFiles: true,
					searchForMissingEpisodes: true
				}
			}
		}
	],
	availabilityCheck: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/{media}'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series/{media}'
		}
	],
	removal: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/lookup?term=tmdb:10331'
		},
		{
			method: 'DELETE',
			path: '/api/radarr/api/v3/movie/{media}?deleteFiles=true&addImportExclusion=false'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series/lookup?term=tvdb:79216'
		},
		{
			method: 'DELETE',
			path: '/api/sonarr/api/v3/series/{media}?deleteFiles=true&addImportExclusion=false'
		}
	],
	taggedMovie: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/tag'
		},
		{
			method: 'POST',
			path: '/api/radarr/api/v3/tag',
			body: {
				label: '2-viewer'
			}
		},
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/lookup?term=tmdb:10331'
		},
		{
			method: 'POST',
			path: '/api/radarr/api/v3/movie',
			body: {
				title: 'Night of the Living Dead',
				qualityProfileId: '{profile}',
				profileId: '{profile}',
				titleSlug: '10331',
				minimumAvailability: 'released',
				tmdbId: 10331,
				year: 1968,
				rootFolderPath: '/movies',
				monitored: true,
				tags: ['{tag}'],
				addOptions: {
					searchForMovie: true
				}
			}
		}
	],
	taggedSeries: [
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/tag'
		},
		{
			method: 'GET',
			path: '/api/sonarr/api/v3/series/lookup?term=tvdb:79216'
		},
		{
			method: 'POST',
			path: '/api/sonarr/api/v3/series',
			body: {
				tvdbId: 79216,
				title: 'The IT Crowd',
				qualityProfileId: '{profile}',
				seasons: [
					{
						seasonNumber: 0,
						monitored: false
					},
					{
						seasonNumber: 1,
						monitored: true
					},
					{
						seasonNumber: 2,
						monitored: false
					},
					{
						seasonNumber: 3,
						monitored: false
					},
					{
						seasonNumber: 4,
						monitored: false
					}
				],
				tags: ['{tag}'],
				seasonFolder: true,
				monitored: true,
				monitorNewItems: 'all',
				rootFolderPath: '/tv',
				seriesType: 'standard',
				addOptions: {
					ignoreEpisodesWithFiles: true,
					searchForMissingEpisodes: true
				}
			}
		}
	],
	withoutSearch: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/lookup?term=tmdb:3082'
		},
		{
			method: 'POST',
			path: '/api/radarr/api/v3/movie',
			body: {
				title: 'Modern Times',
				qualityProfileId: '{profile}',
				profileId: '{profile}',
				titleSlug: '3082',
				minimumAvailability: 'released',
				tmdbId: 3082,
				year: 1936,
				rootFolderPath: '/movies',
				monitored: true,
				tags: [],
				addOptions: {
					searchForMovie: false
				}
			}
		}
	],
	refusedFolder: [
		{
			method: 'GET',
			path: '/api/radarr/api/v3/movie/lookup?term=tmdb:901'
		},
		{
			method: 'POST',
			path: '/api/radarr/api/v3/movie',
			body: {
				title: 'City Lights',
				qualityProfileId: '{profile}',
				profileId: '{profile}',
				titleSlug: '901',
				minimumAvailability: 'released',
				tmdbId: 901,
				year: 1931,
				rootFolderPath: '/not/there',
				monitored: true,
				tags: [],
				addOptions: {
					searchForMovie: true
				}
			}
		}
	]
} satisfies Record<string, RecordedRequest[]>;
