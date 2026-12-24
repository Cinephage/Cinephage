import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb, type TestDatabase } from '../../../test/db-helper';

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

const { evaluateShortfall, recalculateMovieShortfall } = await import('./language-shortfall');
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
