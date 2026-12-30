import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDatabase } from '../../../test/db-helper';
import type { StreamInventory } from '#lib/types/playback.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const { getFileFacts } = await import('./equal-quality');
const {
	closesAudioGap,
	languagesTakenFor,
	evaluateShortfall,
	findAudioGap,
	findAudioLoss,
	findDisprovedAudioClaim,
	probedAudioTrackLanguages,
	recalculateMovieShortfall,
	recalculateSeriesShortfall
} = await import('./language-shortfall');
const { DEFAULT_EFFECTIVE_AUDIO_PREFERENCE } = await import('./audio-preference');

function preference(overrides: Partial<typeof DEFAULT_EFFECTIVE_AUDIO_PREFERENCE> = {}) {
	return { ...DEFAULT_EFFECTIVE_AUDIO_PREFERENCE, ...overrides };
}

describe('evaluateShortfall (truth table)', () => {
	it('returns unknown when no usable audio languages were probed', () => {
		expect(evaluateShortfall(preference({ languages: ['es'] }), [])).toBe('unknown');
		expect(evaluateShortfall(preference({ languages: ['es'] }), ['und', undefined, ''])).toBe(
			'unknown'
		);
	});

	it('returns satisfied under a neutral preference (no expectation)', () => {
		expect(evaluateShortfall(preference(), ['de'])).toBe('satisfied');
	});

	it('matches preferred languages with base-tag fallback (eng → en)', () => {
		expect(evaluateShortfall(preference({ languages: ['es', 'en'] }), ['eng'])).toBe('satisfied');
	});

	it('matches the original language when preferOriginal is on', () => {
		expect(
			evaluateShortfall(
				preference({ preferOriginal: true, originalLanguage: 'ja', languages: [] }),
				['jpn']
			)
		).toBe('satisfied');
	});

	it('flags a shortfall when probed audio matches nothing preferred', () => {
		expect(evaluateShortfall(preference({ languages: ['es', 'en'] }), ['ita'])).toBe('shortfall');
	});

	it('requires every listed language when requireAll is on', () => {
		const preference = {
			...DEFAULT_EFFECTIVE_AUDIO_PREFERENCE,
			languages: ['en', 'es'],
			requireAll: true
		};
		expect(evaluateShortfall(preference, ['eng', 'spa'])).toBe('satisfied');
		expect(evaluateShortfall(preference, ['eng'])).toBe('shortfall');
		expect(evaluateShortfall(preference, ['eng', 'spa', 'deu'])).toBe('satisfied');
	});

	it('ignores the original language when preferOriginal is off', () => {
		expect(
			evaluateShortfall(
				preference({ preferOriginal: false, originalLanguage: 'en', languages: ['es'] }),
				['en']
			)
		).toBe('shortfall');
	});

	describe('with a track that has no usable language tag', () => {
		const german = preference({ preferOriginal: false, languages: ['de'] });

		it('keeps the shortfall when every track is tagged and none matches', () => {
			expect(evaluateShortfall(german, ['eng'])).toBe('shortfall');
			expect(evaluateShortfall(german, ['eng', 'fra'])).toBe('shortfall');
		});

		it('returns unknown when an untagged track sits next to a non-matching one', () => {
			// The untagged track may well be the wanted language.
			expect(evaluateShortfall(german, ['eng', undefined])).toBe('unknown');
			expect(evaluateShortfall(german, ['eng', null])).toBe('unknown');
			expect(evaluateShortfall(german, ['eng', ''])).toBe('unknown');
			expect(evaluateShortfall(german, ['eng', ' '])).toBe('unknown');
			expect(evaluateShortfall(german, ['eng', 'und'])).toBe('unknown');
			expect(evaluateShortfall(german, [undefined, 'eng', 'fra'])).toBe('unknown');
			expect(evaluateShortfall(german, ['eng', 'eng', undefined])).toBe('unknown');
		});

		it('returns unknown when every track is untagged', () => {
			expect(evaluateShortfall(german, [undefined])).toBe('unknown');
			expect(evaluateShortfall(german, ['und', undefined])).toBe('unknown');
		});

		it('stays satisfied when a tagged track matches, whatever else is there', () => {
			expect(evaluateShortfall(german, ['deu', undefined])).toBe('satisfied');
			expect(evaluateShortfall(german, ['und', 'eng', 'ger'])).toBe('satisfied');
		});

		it('applies the same rule to the original-language signal', () => {
			const original = preference({ preferOriginal: true, originalLanguage: 'ja', languages: [] });
			expect(evaluateShortfall(original, ['eng'])).toBe('shortfall');
			expect(evaluateShortfall(original, ['eng', undefined])).toBe('unknown');
			expect(evaluateShortfall(original, ['jpn', undefined])).toBe('satisfied');
		});

		it('stays satisfied under a neutral preference', () => {
			expect(evaluateShortfall(preference(), ['eng', undefined])).toBe('satisfied');
		});

		describe('under requireAll', () => {
			const both = preference({ preferOriginal: false, languages: ['en', 'es'], requireAll: true });

			it('returns unknown as soon as one track is untagged and a language is missing', () => {
				expect(evaluateShortfall(both, ['eng'])).toBe('shortfall');
				expect(evaluateShortfall(both, ['eng', 'ita'])).toBe('shortfall');
				expect(evaluateShortfall(both, ['eng', undefined])).toBe('unknown');
				expect(evaluateShortfall(both, ['eng', 'spa', undefined])).toBe('satisfied');
			});

			it('does not count untagged tracks against the missing languages', () => {
				// Both languages are missing and one track cannot hold two, so this
				// file provably falls short. It is reported as unknown all the same:
				// the rule stays "a shortfall needs every track tagged", which is
				// what a file with a single untagged track already got.
				expect(evaluateShortfall(both, ['ita', undefined])).toBe('unknown');
				expect(evaluateShortfall(both, ['ita', 'und'])).toBe('unknown');
				expect(evaluateShortfall(both, [undefined])).toBe('unknown');
			});
		});
	});
});

describe('recalculateMovieShortfall (persistence)', () => {
	beforeEach(() => {
		testDb.db.run('DELETE FROM movie_files');
		testDb.db.run('DELETE FROM movies');
		testDb.db.run('DELETE FROM language_profiles');
		testDb.db.run('DELETE FROM language_settings');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('flags a movie whose only file contradicts the preference', async () => {
		const movieId = 'movie-1';
		testDb.db
			.insert((await import('#lib/server/db/schema.js')).movies)
			.values({
				id: movieId,
				title: 'Dual Audio Dream',
				tmdbId: 900001,
				path: '/movies/dual-audio-dream',
				monitored: true,
				hasFile: true
			})
			.run();
		testDb.db
			.insert((await import('#lib/server/db/schema.js')).movieFiles)
			.values({
				id: 'file-1',
				movieId,
				relativePath: 'Dual.Audio.Dream.2026.mkv',
				size: 1000,
				mediaInfo: { audioLanguages: ['ita'] }
			})
			.run();

		// Preference: es+en via an instance-default profile
		testDb.db
			.insert((await import('#lib/server/db/schema.js')).languageProfiles)
			.values({
				id: 'profile-es',
				name: 'ES First',
				audio: { preferOriginal: false, languages: ['es', 'en'], mode: 'prefer' },
				subtitles: [{ tag: 'en', variant: 'regular', accessibility: 'any' }],
				cutoffRank: null,
				minimumScore: 70,
				upgradesAllowed: true
			})
			.run();
		testDb.db
			.insert((await import('#lib/server/db/schema.js')).languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'profile-es' })
			.onConflictDoUpdate({
				target: (await import('#lib/server/db/schema.js')).languageSettings.id,
				set: { defaultProfileId: 'profile-es' }
			})
			.run();

		const flagged = await recalculateMovieShortfall(movieId);
		expect(flagged).toBe(true);
		const row = testDb.db
			.select()
			.from((await import('#lib/server/db/schema.js')).movies)
			.all()
			.find((m) => m.id === movieId);
		expect(row?.languageShortfall).toBe(true);
	});

	it('leaves the flag off when the audio satisfies the preference', async () => {
		const movieId = 'movie-2';
		const schema = await import('#lib/server/db/schema.js');
		testDb.db
			.insert(schema.movies)
			.values({
				id: movieId,
				title: 'Good Audio',
				tmdbId: 900002,
				path: '/movies/good-audio',
				monitored: true,
				hasFile: true
			})
			.run();
		testDb.db
			.insert(schema.movieFiles)
			.values({
				id: 'file-2',
				movieId,
				relativePath: 'Good.Audio.2026.mkv',
				size: 1000,
				mediaInfo: { audioLanguages: ['eng'] }
			})
			.run();

		const flagged = await recalculateMovieShortfall(movieId);
		expect(flagged).toBe(false);
	});

	it('never flags unprobed files (absence of evidence is not a shortfall)', async () => {
		const movieId = 'movie-3';
		const schema = await import('#lib/server/db/schema.js');
		testDb.db
			.insert(schema.movies)
			.values({
				id: movieId,
				title: 'Unknown Audio',
				tmdbId: 900003,
				path: '/movies/unknown-audio',
				monitored: true,
				hasFile: true
			})
			.run();
		testDb.db
			.insert(schema.movieFiles)
			.values({
				id: 'file-3',
				movieId,
				relativePath: 'Unknown.Audio.2026.mkv',
				size: 1000,
				mediaInfo: { audioLanguages: [] }
			})
			.run();

		// movie-1's instance-default profile (es+en) may still be set from a
		// prior test in this file's shared db - re-seed to be explicit.
		testDb.db
			.insert(schema.languageProfiles)
			.values({
				id: 'profile-es',
				name: 'ES First',
				audio: { preferOriginal: false, languages: ['es', 'en'], mode: 'prefer' },
				subtitles: [{ tag: 'en', variant: 'regular', accessibility: 'any' }],
				cutoffRank: null,
				minimumScore: 70,
				upgradesAllowed: true
			})
			.run();
		testDb.db
			.insert(schema.languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'profile-es' })
			.onConflictDoUpdate({
				target: schema.languageSettings.id,
				set: { defaultProfileId: 'profile-es' }
			})
			.run();

		expect(await recalculateMovieShortfall(movieId)).toBe(false);
	});

	describe('clears a stale flag', () => {
		async function seedPolishProfileAndMovie(movieId: string, tmdbId: number) {
			const schema = await import('#lib/server/db/schema.js');
			testDb.db
				.insert(schema.languageProfiles)
				.values({
					id: 'profile-pl',
					name: 'Polish Only',
					audio: { preferOriginal: false, languages: ['pl'], mode: 'require' },
					subtitles: [{ tag: 'pl', variant: 'regular', accessibility: 'any' }],
					cutoffRank: null,
					minimumScore: 70,
					upgradesAllowed: true
				})
				.run();
			testDb.db
				.insert(schema.movies)
				.values({
					id: movieId,
					title: 'Polish Dub',
					tmdbId,
					path: '/movies/polish-dub',
					languageProfileId: 'profile-pl',
					hasFile: true
				})
				.run();
			testDb.db
				.insert(schema.movieFiles)
				.values({
					id: `${movieId}-dual`,
					movieId,
					relativePath: 'Polish.Dub.PL.mkv',
					mediaInfo: { audioLanguages: ['pol', 'eng'] }
				})
				.run();
			const storedFlag = () =>
				testDb.db
					.select()
					.from(schema.movies)
					.all()
					.find((m) => m.id === movieId)?.languageShortfall;
			return { schema, storedFlag };
		}

		it('once the English-only file an upgrade replaced is gone', async () => {
			const { schema, storedFlag } = await seedPolishProfileAndMovie('movie-pl-1', 900004);
			testDb.db
				.insert(schema.movieFiles)
				.values({
					id: 'old-english',
					movieId: 'movie-pl-1',
					relativePath: 'Polish.Dub.EN.mkv',
					mediaInfo: { audioLanguages: ['eng'] }
				})
				.run();
			// The import recalculates while the replaced file is still registered.
			expect(await recalculateMovieShortfall('movie-pl-1')).toBe(true);

			testDb.db.delete(schema.movieFiles).where(eq(schema.movieFiles.id, 'old-english')).run();
			expect(storedFlag()).toBe(true);
			expect(await recalculateMovieShortfall('movie-pl-1')).toBe(false);
			expect(storedFlag()).toBe(false);
		});

		it('once the profile accepts the audio the file already has', async () => {
			const { schema, storedFlag } = await seedPolishProfileAndMovie('movie-pl-2', 900005);
			const setAudio = (languages: string[]) =>
				testDb.db
					.update(schema.languageProfiles)
					.set({ audio: { preferOriginal: false, languages, mode: 'require' } })
					.run();
			setAudio(['ja']);
			expect(await recalculateMovieShortfall('movie-pl-2')).toBe(true);

			setAudio(['pl']);
			expect(await recalculateMovieShortfall('movie-pl-2')).toBe(false);
			expect(storedFlag()).toBe(false);
		});
	});
});

describe('recalculation with untagged audio tracks', () => {
	/**
	 * Media info as the probe stores it for a local file: the summary lists the
	 * tagged tracks only, the inventory has one entry per track.
	 */
	function probed(languages: Array<string | undefined>) {
		const streams: StreamInventory = {
			container: 'mkv',
			video: null,
			audio: languages.map((language, position) => ({
				index: position + 1,
				codec: 'ac3',
				language,
				default: position === 0,
				forced: false
			})),
			subtitle: []
		};
		return {
			audioLanguages: languages.filter((language): language is string => language !== undefined),
			streams
		};
	}

	beforeEach(async () => {
		testDb.db.run('DELETE FROM episode_files');
		testDb.db.run('DELETE FROM series');
		testDb.db.run('DELETE FROM movie_files');
		testDb.db.run('DELETE FROM movies');
		testDb.db.run('DELETE FROM language_profiles');
		testDb.db.run('DELETE FROM language_settings');

		const schema = await import('#lib/server/db/schema.js');
		testDb.db
			.insert(schema.languageProfiles)
			.values({
				id: 'profile-de',
				name: 'German',
				audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
				subtitles: [{ tag: 'de', variant: 'regular', accessibility: 'any' }],
				cutoffRank: null,
				minimumScore: 70,
				upgradesAllowed: true
			})
			.run();
		testDb.db
			.insert(schema.languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'profile-de' })
			.onConflictDoUpdate({
				target: schema.languageSettings.id,
				set: { defaultProfileId: 'profile-de' }
			})
			.run();
	});

	async function seedMovie(mediaInfo: ReturnType<typeof probed> | { audioLanguages: string[] }) {
		const schema = await import('#lib/server/db/schema.js');
		testDb.db
			.insert(schema.movies)
			.values({
				id: 'movie-untagged',
				title: 'Untagged Track',
				tmdbId: 900010,
				path: '/movies/untagged-track',
				hasFile: true,
				// A flag raised before the rule changed must be cleared again.
				languageShortfall: true
			})
			.run();
		testDb.db
			.insert(schema.movieFiles)
			.values({
				id: 'movie-untagged-file',
				movieId: 'movie-untagged',
				relativePath: 'Untagged.Track.2026.mkv',
				mediaInfo
			})
			.run();
		const storedFlag = () =>
			testDb.db
				.select()
				.from(schema.movies)
				.all()
				.find((movie) => movie.id === 'movie-untagged')?.languageShortfall;
		const setMediaInfo = (next: { audioLanguages: string[] }) =>
			testDb.db
				.update(schema.movieFiles)
				.set({ mediaInfo: next })
				.where(eq(schema.movieFiles.id, 'movie-untagged-file'))
				.run();
		return { storedFlag, setMediaInfo };
	}

	async function seedSeries(files: Array<ReturnType<typeof probed>>) {
		const schema = await import('#lib/server/db/schema.js');
		testDb.db
			.insert(schema.series)
			.values({
				id: 'series-untagged',
				title: 'Untagged Show',
				tmdbId: 900011,
				path: '/tv/untagged-show',
				languageShortfall: true
			})
			.run();
		files.forEach((mediaInfo, position) => {
			testDb.db
				.insert(schema.episodeFiles)
				.values({
					id: `series-untagged-file-${position + 1}`,
					seriesId: 'series-untagged',
					seasonNumber: 1,
					relativePath: `Season 01/Untagged.Show.S01E0${position + 1}.mkv`,
					mediaInfo
				})
				.run();
		});
		return () =>
			testDb.db
				.select()
				.from(schema.series)
				.all()
				.find((row) => row.id === 'series-untagged')?.languageShortfall;
	}

	it('reads one language per track from the inventory', () => {
		expect(probedAudioTrackLanguages(probed(['ita', undefined, 'und']))).toEqual([
			'ita',
			undefined,
			'und'
		]);
	});

	it('falls back to the summary when there is no inventory', () => {
		expect(probedAudioTrackLanguages({ audioLanguages: ['ita', 'eng'] })).toEqual(['ita', 'eng']);
		expect(probedAudioTrackLanguages({})).toEqual([]);
		expect(probedAudioTrackLanguages(null)).toEqual([]);
	});

	it('does not trust an inventory that is approximate or unreadable', () => {
		// Defensive, neither is stored today. An approximate inventory is built
		// on the fly from the summary for playback and knows the first track
		// only; a stored one without an audio list must not fail the
		// recalculation, which used to read the summary alone.
		expect(
			probedAudioTrackLanguages({
				audioLanguages: ['ita', 'eng'],
				streams: { ...probed(['ita']).streams, approximate: true }
			})
		).toEqual(['ita', 'eng']);
		expect(
			probedAudioTrackLanguages({
				audioLanguages: ['ita', 'eng'],
				streams: { container: 'mkv' } as StreamInventory
			})
		).toEqual(['ita', 'eng']);
	});

	it('does not flag a movie whose untagged track may be the wanted language', async () => {
		const { storedFlag } = await seedMovie(probed(['ita', undefined]));

		expect(await recalculateMovieShortfall('movie-untagged')).toBe(false);
		expect(storedFlag()).toBe(false);
	});

	it('still flags a movie whose tracks are all tagged and none matches', async () => {
		const { storedFlag } = await seedMovie(probed(['ita', 'eng']));

		expect(await recalculateMovieShortfall('movie-untagged')).toBe(true);
		expect(storedFlag()).toBe(true);
	});

	it('leaves the flag off when a tagged track matches next to an untagged one', async () => {
		const { storedFlag } = await seedMovie(probed([undefined, 'deu']));

		expect(await recalculateMovieShortfall('movie-untagged')).toBe(false);
		expect(storedFlag()).toBe(false);
	});

	it('judges a file probed before the track inventory existed by its summary', async () => {
		const { storedFlag, setMediaInfo } = await seedMovie({ audioLanguages: ['ita'] });
		// The summary cannot show a track without a tag, so this stays flagged.
		expect(await recalculateMovieShortfall('movie-untagged')).toBe(true);

		// An explicit `und` tag is kept in the summary and counts as untagged.
		setMediaInfo({ audioLanguages: ['ita', 'und'] });
		expect(await recalculateMovieShortfall('movie-untagged')).toBe(false);
		expect(storedFlag()).toBe(false);
	});

	it('does not flag a series for an episode file with an untagged track', async () => {
		const storedFlag = await seedSeries([probed(['deu']), probed(['eng', undefined])]);

		expect(await recalculateSeriesShortfall('series-untagged')).toBe(false);
		expect(storedFlag()).toBe(false);
	});

	it('still flags a series when an episode file is fully tagged and does not match', async () => {
		const storedFlag = await seedSeries([probed(['eng', undefined]), probed(['eng', 'fra'])]);

		expect(await recalculateSeriesShortfall('series-untagged')).toBe(true);
		expect(storedFlag()).toBe(true);
	});
});

describe('findDisprovedAudioClaim', () => {
	const german = preference({ preferOriginal: false, languages: ['de'] });

	/** One local file with the given audio tracks, `undefined` for an untagged one. */
	function file(...languages: Array<string | undefined>) {
		return {
			audioLanguages: languages.filter((language): language is string => language !== undefined),
			streams: {
				container: 'mkv',
				video: null,
				audio: languages.map((language, position) => ({
					index: position + 1,
					codec: 'ac3',
					language,
					default: position === 0,
					forced: false
				})),
				subtitle: []
			} satisfies StreamInventory
		};
	}

	it('reports the claimed language and what the file has instead', () => {
		expect(
			findDisprovedAudioClaim(
				german,
				'Test.Movie.2026.German.DL.1080p.WEB.h264-GRP',
				['Test Movie'],
				[file('eng')]
			)
		).toEqual({ claimed: ['de'], probed: ['eng'] });
	});

	it.each([
		['a title without a language tag', 'Test.Movie.2026.1080p.WEB.h264-GRP'],
		['multi alone', 'Test.Movie.2026.MULTi.1080p.WEB.h264-GRP'],
		['a tag for a language nobody asked for', 'Test.Movie.2026.French.1080p.WEB.h264-GRP'],
		['a subtitled release', 'Test.Movie.2026.German.Subbed.1080p.WEB.h264-GRP'],
		['a subtitle list', 'Test.Movie.2026.1080p.WEB.h264.Sub.Ger-GRP']
	])('does not read %s as a claim', (_label, title) => {
		expect(findDisprovedAudioClaim(german, title, ['Test Movie'], [file('eng')])).toBeNull();
	});

	it.each([
		['fr', 'VOSTFR'],
		['fr', 'VOST.French'],
		['fr', 'VO.ST.FR.French'],
		['fr', 'ST.FR.French'],
		['fr', 'STFR.French'],
		['fr', 'SUBFRENCH.French'],
		['fr', 'French.Sous-titres'],
		['es', 'Subtitulos.Espanol'],
		['es', 'Subt\u00edtulos.Espanol'],
		['es', 'Subtitulado.Latino'],
		['es', 'VOSE.Spanish'],
		['it', 'Sottotitoli.ITA'],
		['pt', 'Legendado.POR'],
		['pt', 'Legendas.POR'],
		['de', 'Untertitel.Deutsch'],
		['de', 'German.OmU'],
		['de', 'German-Subbed'],
		['de', 'GerSub.German'],
		['de', 'German.HardSubbed'],
		['de', 'German.MultiSubs'],
		['nl', 'Dutch.Ondertiteld'],
		['pl', 'Polish.Napisy'],
		['cs', 'Czech.Titulky'],
		['de', 'German.PGS'],
		['de', 'Ger.Eng.PGS'],
		['de', 'ENG.BluRay.Ger.Fre.Spa.PGS'],
		['de', 'PGS.German'],
		['de', 'German.SRT'],
		['de', 'German.SDH'],
		['de', 'German.CC'],
		['de', 'German.Forced'],
		['de', 'GER.HC'],
		['de', 'HC.German'],
		['de', 'GERMAN.ST'],
		['de', 'German.UT'],
		['de', 'Eng.Audio.Ger.Softcoded'],
		['de', 'German.Hard-Coded'],
		['de', 'German.HardCode'],
		['de', 'German.SoftCode'],
		['de', 'German.HCRip'],
		['de', 'German.Closed.Captions'],
		['de', 'German.Closed.Captioned'],
		['de', 'German.Captions'],
		['de', 'German.IDX'],
		['de', 'German.PGSs'],
		['de', 'German.SRTs'],
		['de', 'German.TextST'],
		// The audio claim is real here. It is given up: a missed claim costs
		// another download at most, a wrong one bans a correct release.
		['de', 'German.DL.Forced.Subs'],
		['ru', 'Russian.\u0421\u0443\u0431\u0442\u0438\u0442\u0440\u044b']
	])('does not read a subtitle announcement as a claim of %s audio: %s', (language, tags) => {
		const wanted = preference({ preferOriginal: false, languages: [language] });
		const title = `Test.Movie.2026.${tags}.1080p.WEB.h264-GRP`;
		expect(findDisprovedAudioClaim(wanted, title, ['Test Movie'], [file('eng')])).toBeNull();
	});

	it.each([
		'Test.Movie.2026.1080p.WEB.h264-DAN',
		'Test.Movie.2026.1080p.WEB.h264-DAN.mkv',
		'Test.Movie.2026.1080p.WEB.h264-DAN[rartv]',
		'Test.Show.S01E01-DAN',
		'[DAN] Test Show - 01 (1080p)'
	])('does not read the release group as a claim: %s', (title) => {
		const danish = preference({ preferOriginal: false, languages: ['da'] });
		expect(findDisprovedAudioClaim(danish, title, [], [file('eng')])).toBeNull();
	});

	it.each([
		'Test.Movie.2026.DAN.1080p.WEB.h264-DAN',
		'Test.Movie.2026.Danish.1080p.WEB.h264-GRP',
		'Test.Movie.2026.Danish.1080p.WEB.h264-GRP[rartv]',
		'[GRP] Test Show - 01 (1080p) Danish'
	])('still reads the language tag next to a release group: %s', (title) => {
		const danish = preference({ preferOriginal: false, languages: ['da'] });
		expect(findDisprovedAudioClaim(danish, title, [], [file('eng')])).toEqual({
			claimed: ['da'],
			probed: ['eng']
		});
	});

	it.each(['', 'und', 'mul', 'mis', 'zxx', 'qaa', 'qtz', 'xyz'])(
		'proves nothing with a track tagged "%s", alone or next to a known one',
		(tag) => {
			const title = 'Test.Movie.2026.German.1080p.WEB.h264-GRP';
			expect(findDisprovedAudioClaim(german, title, [], [file(tag)])).toBeNull();
			expect(findDisprovedAudioClaim(german, title, [], [file('eng', tag)])).toBeNull();
		}
	);

	it('does not take Cantonese audio as proof against a Chinese tag', () => {
		const chinese = preference({ preferOriginal: false, languages: ['zh'] });
		expect(
			findDisprovedAudioClaim(chinese, 'Test.Movie.2026.Chinese.1080p-GRP', [], [file('yue')])
		).toBeNull();
	});

	it.each(['German.DL', 'German.AC3', 'Hardcore.German', 'German.CCTV', 'STV.German'])(
		'still reads an audio claim without a subtitle word: %s',
		(tags) => {
			const title = `Test.Movie.2026.${tags}.1080p.WEB.h264-GRP`;
			expect(findDisprovedAudioClaim(german, title, [], [file('eng')])?.claimed).toEqual(['de']);
		}
	);

	it('does not take a name like "Kick-Ass" for a subtitle format', () => {
		const title = 'Kick-Ass.2010.German.DL.1080p.BluRay.x264-GRP';
		expect(findDisprovedAudioClaim(german, title, ['Kick-Ass'], [file('eng')])?.claimed).toEqual([
			'de'
		]);
	});

	it.each(['sh', 'hbs'])(
		'does not take Serbo-Croatian audio (%s) as proof against the languages it covers',
		(tag) => {
			for (const [language, name] of [
				['hr', 'Croatian'],
				['bs', 'Bosnian'],
				['sr', 'Serbian']
			]) {
				const wanted = preference({ preferOriginal: false, languages: [language, 'en'] });
				const title = `Test.Movie.2026.${name}.1080p.WEB.h264-GRP`;
				expect(findDisprovedAudioClaim(wanted, title, [], [file(tag)])).toBeNull();
				expect(findDisprovedAudioClaim(wanted, title, [], [file(tag, 'eng')])).toBeNull();
			}
		}
	);

	it('does not read a word of the item name as a claim', () => {
		const italian = preference({ preferOriginal: false, languages: ['it'] });
		expect(
			findDisprovedAudioClaim(
				italian,
				'The.Italian.Job.2003.1080p.BluRay.x264-GRP',
				['The Italian Job'],
				[file('eng')]
			)
		).toBeNull();
	});

	const approximate = (info: ReturnType<typeof file>) => ({
		...info,
		streams: { ...info.streams, approximate: true as const }
	});
	const pack = 'Test.Show.S01.German.DL.1080p.WEB.h264-GRP';

	it.each([
		['the file has the language', [file('ger', 'eng')]],
		['the file has an untagged track', [file('eng', undefined)]],
		['nothing was probed', [null]],
		['only the summary is known', [{ audioLanguages: ['eng'] }]],
		['one file of a pack keeps the promise', [file('eng'), file('deu')]],
		['the inventory is approximate', [approximate(file('eng'))]],
		['no file was imported', []],
		['one file of a pack has an untagged track', [file('eng'), file(undefined)]],
		['one file of a pack was not probed', [file('eng'), null]]
	])('proves nothing when %s', (_label, files) => {
		expect(findDisprovedAudioClaim(german, pack, ['Test Show'], files)).toBeNull();
	});

	it('is disproved by a pack when every file proves it', () => {
		expect(
			findDisprovedAudioClaim(german, pack, ['Test Show'], [file('eng'), file('fre', 'eng')])
		).toEqual({ claimed: ['de'], probed: ['eng', 'fre'] });
	});

	describe('when the files have another listed language', () => {
		const list = ['de', 'en'];
		const byOrder = preference({ preferOriginal: false, languages: list });
		const originalFirst = (originalLanguage: string, languages = list) =>
			preference({ preferOriginal: true, languages, originalLanguage });
		const title = (tags: string) => `Test.Movie.2026.${tags}.1080p.WEB.h264-GRP`;
		const german = { claimed: ['de'], probed: ['eng'] };
		const english = { claimed: ['en'], probed: ['ger'] };

		it.each([
			['a better one was claimed', byOrder, 'German', german],
			['a better one was claimed next to it', byOrder, 'German.English', german],
			['the original was claimed and ranks first', originalFirst('en'), 'English', english],
			['the original ranks first in the list as well', originalFirst('de'), 'German', german],
			['the original is not in the list', originalFirst('ja'), 'German', german]
		])('is disproved when %s', (_label, wanted, tags, expected) => {
			const files = expected.probed.map((language) => file(language));
			expect(findDisprovedAudioClaim(wanted, title(tags), [], files)).toEqual(expected);
		});

		it.each([
			['a worse one was claimed', byOrder, 'English', ['ger']],
			['the claimed one is there as well', byOrder, 'German', ['ger', 'eng']],
			['they have the original, which ranks first', originalFirst('en'), 'German', ['eng']],
			['they have the original, first in the list', originalFirst('de'), 'English', ['ger']],
			['the audio is not settled', byOrder, 'German', ['eng', undefined]],
			['nothing is preferred', preference(), 'German', ['eng']]
		])('proves nothing when %s', (_label, wanted, tags, languages) => {
			expect(findDisprovedAudioClaim(wanted, title(tags), [], [file(...languages)])).toBeNull();
		});

		it('is disproved by a pack only when no file is better than the claim', () => {
			const three = preference({ preferOriginal: false, languages: ['ja', 'de', 'en'] });
			expect(findDisprovedAudioClaim(three, pack, [], [file('eng'), file('fre')])).toEqual({
				claimed: ['de'],
				probed: ['eng', 'fre']
			});
			expect(findDisprovedAudioClaim(three, pack, [], [file('eng'), file('jpn')])).toBeNull();
			expect(findDisprovedAudioClaim(three, pack, [], [file('eng'), file('ger')])).toBeNull();
		});
	});

	it('names only the missing language when every listed one is required', () => {
		const both = preference({ preferOriginal: false, languages: ['de', 'es'], requireAll: true });
		expect(
			findDisprovedAudioClaim(both, 'Test.Movie.2026.German.1080p-GRP', [], [file('deu')])
		).toBeNull();
		expect(
			findDisprovedAudioClaim(both, 'Test.Movie.2026.German.Spanish.1080p-GRP', [], [file('deu')])
		).toEqual({ claimed: ['es'], probed: ['deu'] });
	});

	it('does not disprove an original-language claim when no list is set', () => {
		const original = preference({ preferOriginal: true, languages: [], originalLanguage: 'ja' });
		expect(
			findDisprovedAudioClaim(original, 'Test.Movie.2026.Japanese.1080p-GRP', [], [file('eng')])
		).toBeNull();
	});
});

describe('findAudioLoss', () => {
	type Tracks = Array<string | undefined>;

	/** Media info with a complete per-track inventory. */
	const file = (...languages: Tracks) => ({
		audioLanguages: languages.filter((language) => language !== undefined),
		streams: {
			container: 'mkv',
			video: null,
			audio: languages.map((language, index) => ({
				index,
				codec: 'ac3',
				language,
				default: index === 0,
				forced: false
			})),
			subtitle: []
		} as StreamInventory
	});
	const german = preference({ preferOriginal: false, languages: ['de'] });
	const originalListed = preference({
		preferOriginal: true,
		originalLanguage: 'en',
		languages: ['de', 'en']
	});
	const ordered = preference({
		preferOriginal: false,
		originalLanguage: 'en',
		languages: ['de', 'en']
	});
	const foreign = preference({
		preferOriginal: true,
		originalLanguage: 'ja',
		languages: ['de', 'en']
	});
	const all = preference({ preferOriginal: false, languages: ['de', 'en'], requireAll: true });

	it.each<[string, typeof german, Tracks, Tracks, string[] | null]>([
		['satisfied -> shortfall', german, ['ger'], ['eng'], ['de']],
		['satisfied by one of two tracks -> shortfall', german, ['ger', undefined], ['eng'], ['de']],
		['regional tag -> shortfall', german, ['de-AT'], ['eng', 'fre'], ['de']],
		['satisfied -> satisfied', german, ['ger'], ['ger', 'eng'], null],
		['satisfied -> untagged', german, ['ger'], [undefined], null],
		['satisfied -> one track untagged', german, ['ger'], ['eng', undefined], null],
		['satisfied -> special code', german, ['ger'], ['eng', 'mis'], null],
		['satisfied -> code the table lacks', german, ['ger'], ['qaa'], null],
		['satisfied -> no audio track', german, ['ger'], [], null],
		['shortfall -> shortfall', german, ['eng'], ['fre'], null],
		['unknown -> shortfall', german, ['eng', undefined], ['eng'], null],
		['nothing probed -> shortfall', german, [], ['eng'], null],
		['two listed: first -> second', ordered, ['ger'], ['eng'], ['de']],
		['two listed: second -> first', ordered, ['eng'], ['ger'], null],
		['two listed: both -> second', ordered, ['ger', 'eng'], ['eng'], ['de']],
		['two listed: both -> first', ordered, ['ger', 'eng'], ['ger'], null],
		['two listed: first and untagged -> second', ordered, ['ger', undefined], ['eng'], ['de']],
		['two listed: first -> second and untagged', ordered, ['ger'], ['eng', undefined], null],
		['original listed second: it ranks first', originalListed, ['ger'], ['eng'], null],
		['original listed second: it is what is lost', originalListed, ['eng'], ['ger'], ['en']],
		['original not listed: does not count, first -> second', foreign, ['ger'], ['eng'], ['de']],
		['original not listed: does not count, second -> first', foreign, ['eng'], ['ger'], null],
		['original not listed: listed -> original', foreign, ['eng'], ['jpn'], ['en']],
		['original not listed: original -> listed', foreign, ['jpn'], ['eng'], null],
		['original among the listed: none left', originalListed, ['ger', 'eng'], ['fre'], ['de', 'en']],
		['all required: one of two lost', all, ['ger', 'eng'], ['eng'], ['de']],
		['all required: traded for the other', all, ['ger'], ['eng'], ['de']],
		['all required: neither before nor after', all, ['fre'], ['eng'], null],
		['all required: extra untagged track', all, ['ger', undefined], ['eng'], ['de']],
		['all required: all there', all, ['ger'], ['ger', 'eng'], null]
	])('%s', (_label, wanted, existing, incoming, lost) => {
		expect(findAudioLoss(wanted, file(...existing), file(...incoming))?.lost ?? null).toEqual(lost);
	});

	it('names what the new file has instead, once per language', () => {
		expect(findAudioLoss(german, file('ger'), file('eng', 'eng', 'fre'))).toEqual({
			lost: ['de'],
			incoming: ['eng', 'fre']
		});
	});

	it('needs the inventory of the new file, not of the existing one', () => {
		expect(findAudioLoss(german, { audioLanguages: ['de'] }, file('eng'))).not.toBeNull();
		expect(findAudioLoss(german, file('ger'), { audioLanguages: ['en'] })).toBeNull();
		expect(findAudioLoss(german, null, file('eng'))).toBeNull();
		expect(findAudioLoss(german, file('ger'), null)).toBeNull();
	});

	it('ignores a preference without a list, which is also the default without a profile', () => {
		const original = preference({ preferOriginal: true, originalLanguage: 'de' });
		expect(evaluateShortfall(original, ['eng'])).toBe('shortfall');
		expect(findAudioLoss(original, file('ger'), file('eng'))).toBeNull();
	});
});

describe('findAudioGap and closesAudioGap', () => {
	function probed(...languages: Array<string | undefined>) {
		return {
			streams: {
				container: 'mkv',
				video: null,
				audio: languages.map((language, position) => ({
					index: position + 1,
					codec: 'ac3',
					language,
					default: position === 0,
					forced: false
				})),
				subtitle: []
			}
		} as { streams: StreamInventory };
	}
	const withChannels = (streams: StreamInventory, channels: number) => ({
		...streams,
		audio: streams.audio.map((track) => ({ ...track, channels }))
	});
	const list = (languages: string[], rest = {}) =>
		preference({ preferOriginal: false, languages, ...rest });

	it.each([
		['the only language', list(['de']), ['eng'], ['de']],
		['the first of two', list(['de', 'en']), ['eng'], ['de']],
		['the second of two', list(['de', 'en']), ['ger'], undefined],
		['every better one', list(['de', 'fr', 'en']), ['eng'], ['de', 'fr']],
		['none', list(['de']), ['ger', 'eng'], undefined],
		['any of the required ones', list(['de', 'en'], { requireAll: true }), ['ger'], ['en']],
		[
			'none below the preferred original',
			list(['de', 'en'], { preferOriginal: true, originalLanguage: 'en' }),
			['eng'],
			undefined
		],
		['nothing without a list', preference({ originalLanguage: 'de' }), ['eng'], undefined],
		['nothing next to an untagged track', list(['de']), ['eng', undefined], undefined]
	])('finds %s', (_label, wanted, audio, missing) => {
		expect(findAudioGap(wanted, probed(...audio))?.missing).toEqual(missing);
	});

	it('needs a probe result', () => {
		expect(findAudioGap(list(['de']), null)).toBeNull();
		expect(findAudioGap(list(['de']), { audioLanguages: ['eng'] })).toBeNull();
	});

	const gap = {
		preference: list(['de', 'en']),
		missing: ['de'],
		present: ['en'],
		itemNames: ['Test Movie'],
		triedTitles: ['Test.Movie.2026.German.DD5.1.1080p.WEB.h264-OLD'],
		file: getFileFacts({
			relativePath: 'Test.Movie.2026.DD5.1.1080p.WEB.h264-AAA.mkv',
			size: 4e9,
			mediaInfo: { streams: withChannels(probed('eng').streams, 6) }
		})
	};
	const release = (title: string) => ({ title, size: 4e9 });

	it.each([
		['Test.Movie.2026.German.DD5.1.1080p.WEB.h264-NEW', true],
		['Test.Movie.2026.MULTi.DD5.1.1080p.WEB.h264-NEW', false],
		['Test.Movie.2026.English.DD5.1.1080p.WEB.h264-NEW', false],
		['Test.Movie.2026.German.Subbed.DD5.1.1080p.WEB.h264-NEW', false],
		['Test Movie 2026 German DD5 1 1080p WEB h264 OLD', false]
	])('%s: %s', (title, expected) => {
		expect(closesAudioGap(gap, release(title))).toBe(expected);
	});

	it('does not take a word of the item name for a claim', () => {
		const named = { ...gap, itemNames: ['The German'] };
		expect(closesAudioGap(named, release('The.German.2026.DD5.1.1080p.WEB.h264-NEW'))).toBe(false);
	});

	it.each([
		['the claimed language', {}, 'German', ['de']],
		['the best of several', {}, 'German.French', ['de']],
		['only the claimed one', {}, 'French', ['fr']],
		['each when all are required', { requireAll: true }, 'German.French', ['de', 'fr']]
	])('makes the import prove %s', (_label, rest, tags, expected) => {
		const wanted = { ...gap, preference: list(['de', 'fr', 'en'], rest), missing: ['de', 'fr'] };
		const title = `Test.Movie.2026.${tags}.DD5.1.1080p.WEB.h264-NEW`;
		expect(languagesTakenFor(wanted, title)).toEqual(expected);
	});

	it('is false without a gap', () => {
		expect(
			closesAudioGap(undefined, release('Test.Movie.2026.German.DD5.1.1080p.WEB.h264-NEW'))
		).toBe(false);
	});
});
