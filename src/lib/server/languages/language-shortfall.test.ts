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

const {
	evaluateShortfall,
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
