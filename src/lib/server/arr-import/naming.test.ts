import { describe, expect, it } from 'vitest';
import { DEFAULT_NAMING_CONFIG, NamingService } from '#lib/server/library/naming/NamingService.js';
import { convertFormat, convertNaming } from './naming.js';

const TITLE = ['Title', 'CleanTitle', 'MediaId', 'SeriesId'];
const EPISODE = ['Episode', 'AirDate', 'Absolute'];

describe('convertFormat', () => {
	it.each([
		['{Movie Title} ({Release Year})', '{Title} ({Year})'],
		['{Movie CleanTitle} {(Release Year)}', '{CleanTitle} {({Year})}'],
		['{Movie Title:FR}{-Release Group}', '{Title:FR}{-{ReleaseGroup}}'],
		['{Movie Title} {Quality Title}', '{Title} {Quality}'],
		['{Movie Title} [tmdbid-{TmdbId}]', '{Title} [tmdbid-{TmdbId}]'],
		['{Movie Title} {tmdb-{TmdbId}}', '{Title} {MediaId}'],
		['{Movie Collection}\\{Movie Title}', '{Collection}/{Title}'],
		['{Movie Title}{ Quality Full}', '{Title} {QualityFull}'],
		[
			'{Movie Title} {[Mediainfo AudioCodec}{ Mediainfo AudioChannels]}{[Quality Full]}',
			'{Title} {[{AudioCodec} {AudioChannels}]}{[{QualityFull}]}'
		]
	])('translates %s', (source, format) => {
		expect(convertFormat('radarr', source, TITLE)).toEqual({ format, dropped: [], changed: [] });
	});

	it('translates the defaults of Sonarr', () => {
		const episode = '{Series Title} - S{season:00}E{episode:00} - {Episode Title} {Quality Full}';
		expect(convertFormat('sonarr', episode, EPISODE)).toEqual({
			format: '{Title} - S{Season:00}E{Episode:00} - {EpisodeTitle} {QualityFull}',
			dropped: [],
			changed: []
		});
		expect(convertFormat('sonarr', '{Series Title} - {Air-Date}', EPISODE)).toEqual({
			format: '{Title} - {AirDate}',
			dropped: [],
			changed: []
		});
		expect(convertFormat('sonarr', '{Series TitleYear} {tvdb-{TvdbId}}', TITLE)).toEqual({
			format: '{Title} ({Year}) {SeriesId}',
			dropped: [],
			changed: []
		});
		expect(convertFormat('sonarr', 'Season {season}', ['Season']).format).toBe('Season {Season}');
	});

	it('names the tokens it leaves out, with the marks around them', () => {
		expect(
			convertFormat(
				'sonarr',
				'{Series Title} [tvmazeid-{TvMazeId}]{[Custom Formats]} {[MediaInfo VideoDynamicRange}{ Quality Full]}',
				TITLE
			)
		).toEqual({
			format: '{Title} {[ {QualityFull}]}',
			dropped: ['TvMazeId', 'Custom Formats', 'MediaInfo VideoDynamicRange'],
			changed: []
		});
	});

	it('names the tokens that come out another way', () => {
		const changedIn = (source: string) => convertFormat('radarr', source, TITLE);
		expect(changedIn('{Movie TitleThe}')).toMatchObject({
			format: '{Title}',
			changed: ['Movie TitleThe']
		});
		expect(changedIn('{Movie.Title}')).toMatchObject({ changed: ['Movie.Title'] });
		expect(changedIn('{movie title} {release year}')).toMatchObject({ changed: ['movie title'] });
		expect(changedIn('{Movie Title:30}')).toMatchObject({
			format: '{Title}',
			changed: ['Movie Title:30']
		});
		// Plex reads both, but this is another id.
		expect(changedIn('{Movie Title} {imdb-{ImdbId}}')).toMatchObject({
			format: '{Title} {MediaId}',
			changed: ['ImdbId']
		});
		expect(changedIn('{Movie Title} {edition-{Edition Tags}}')).toMatchObject({
			format: '{Title} {edition-{Edition}}',
			changed: ['Edition Tags']
		});
	});

	it('does not translate a format that would give every file the same name', () => {
		expect(convertFormat('radarr', '{Original Title}', TITLE)).toEqual({
			format: null,
			dropped: ['Original Title'],
			changed: []
		});
		expect(convertFormat('radarr', '{Movie TitleFirstCharacter}', TITLE).format).toBeNull();
		expect(convertFormat('sonarr', '{Series Title}', EPISODE).format).toBeNull();
	});

	it('gives the same names as the app', () => {
		const source =
			'{Movie CleanTitle} {(Release Year)} - {edition-{Edition Tags}} {[MediaInfo 3D]}{[Custom Formats]}{[Quality Full]}{[Mediainfo AudioCodec}{ Mediainfo AudioChannels]}{[MediaInfo VideoDynamicRangeType]}{[Mediainfo VideoCodec]}{-Release Group}';
		const { format } = convertFormat('radarr', source, TITLE);
		const service = new NamingService({ ...DEFAULT_NAMING_CONFIG, movieFileFormat: format! });
		expect(
			service.generateMovieFileName({
				title: 'The Movie Title',
				year: 2010,
				resolution: '1080p',
				source: 'bluray',
				audioCodec: 'DTS',
				audioChannels: '5.1',
				codec: 'x264',
				releaseGroup: 'EVOLVE'
			})
		).toBe('The Movie Title (2010) - [Bluray-1080p][DTS 5.1][x264]-EVOLVE');
	});
});

describe('convertNaming', () => {
	const plans = (...args: Parameters<typeof convertNaming>) =>
		Object.fromEntries(convertNaming(...args).map(({ plan }) => [plan.key, plan]));

	it('goes by what the multi-episode style looks like, not by its name', () => {
		const styles = [0, 1, 2, 3, 4, 5].map((multiEpisodeStyle) => {
			const [{ plan, changes }] = convertNaming(
				'sonarr',
				{ multiEpisodeStyle },
				DEFAULT_NAMING_CONFIG
			);
			return [changes?.multiEpisodeStyle, plan.changed.length === 0];
		});
		expect(styles).toEqual([
			['duplicate', false],
			['repeat', false],
			['extend', true],
			['duplicate', true],
			['range', false],
			['range', true]
		]);
	});

	it('reads the colon setting of both apps, and says when there is none like it', () => {
		const read = (naming: Parameters<typeof convertNaming>[1]) =>
			convertNaming('radarr', naming, DEFAULT_NAMING_CONFIG)[0];
		expect(read({ colonReplacementFormat: 'spaceDash' }).changes).toEqual({
			colonReplacement: 'spaceDash'
		});
		expect(read({ colonReplacementFormat: 1 }).changes).toEqual({ colonReplacement: 'dash' });
		expect(read({ colonReplacementFormat: 4, replaceIllegalCharacters: false }).changes).toEqual({
			colonReplacement: 'delete'
		});
		expect(read({ colonReplacementFormat: 5, customColonReplacementFormat: '~' })).toMatchObject({
			changes: null,
			plan: { status: 'unsupported', source: '~', example: null }
		});
	});

	it('shows a name made with all the settings, and what is set already', () => {
		const result = plans(
			'radarr',
			{
				standardMovieFormat: '{Movie Title} ({Release Year}) {Quality Title}',
				movieFolderFormat: '{Movie Title}',
				colonReplacementFormat: 'dash'
			},
			{ ...DEFAULT_NAMING_CONFIG, movieFolderFormat: '{Title}' }
		);
		expect(result.movieFileFormat).toMatchObject({
			status: 'new',
			example: 'The Example- Part One (2012) Bluray-1080p'
		});
		expect(result.movieFolderFormat.status).toBe('exists');
	});

	it('only knows two ways to name the folder of the specials', () => {
		const specials = (specialsFolderFormat: string) =>
			convertNaming(
				'sonarr',
				{ specialsFolderFormat, seasonFolderFormat: 'Season {season:00}' },
				DEFAULT_NAMING_CONFIG
			)[1].changes;
		expect(specials('Specials')).toEqual({ useSpecialsFolder: true });
		expect(specials('Season {season:00}')).toEqual({ useSpecialsFolder: false });
		expect(specials('Extras')).toBeNull();
	});
});
