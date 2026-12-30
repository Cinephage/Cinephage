import { db } from '#lib/server/db/index.js';
import { movies, series, episodes, seasons } from '#lib/server/db/schema.js';
import { and, eq } from 'drizzle-orm';
import { tmdb } from '#lib/server/tmdb.js';
import { isGeneratedEpisodeTitle } from './episode-title.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'system' as const });

/** Per-item metadata language override mode (mirrors the DB column). */
export type MetadataLanguageMode = 'inherit' | 'original' | 'explicit';

/**
 * Resolve the TMDB request language from the v2 mode/value pair when the
 * original language is already known (row already loaded).
 * - 'explicit' → the stored locale
 * - 'original' → the item's original_language
 * - 'inherit'/null → null (global default)
 */
export function resolveLanguageForFetch(
	mode: string | null | undefined,
	value: string | null | undefined,
	originalLanguage: string | null
): string | null {
	if (mode === 'explicit') return value || null;
	if (mode === 'original') return originalLanguage || null;
	return null;
}

/** Options for {@link resolveLanguage}. */
export interface ResolveLanguageOptions {
	/**
	 * The item's persisted `original_language`. When provided, mode 'original'
	 * never touches the network.
	 */
	originalLanguage?: string | null;
	/**
	 * Called with the probed original language when mode is 'original' and the
	 * persisted value was null, so callers can persist it (lazy backfill).
	 */
	onProbed?: (originalLanguage: string) => Promise<void> | void;
}

/**
 * Resolve the TMDB request language from the v2 mode/value pair.
 * - 'explicit' → the stored locale
 * - 'original' → the persisted original_language; TMDB is probed (via the
 *   details endpoint) only when the persisted value is null, and a successful
 *   probe is reported to `onProbed` for lazy write-back
 * - 'inherit'/null → null (global default)
 */
export async function resolveLanguage(
	mode: string | null | undefined,
	value: string | null | undefined,
	endpoint: string,
	options: ResolveLanguageOptions = {}
): Promise<string | null> {
	if (mode === 'explicit') return value || null;
	if (mode === 'original') {
		if (options.originalLanguage) return options.originalLanguage;
		try {
			const details = await tmdb.fetch(endpoint);
			const d = details as Record<string, unknown>;
			const probed = (d.original_language as string) || null;
			if (probed) await options.onProbed?.(probed);
			return probed;
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * Derive the deprecated single-string `metadataLanguage` view from the v2 pair
 * (kept one release for old clients): explicit → value, original → 'original',
 * inherit/null → null.
 */
export function metadataLanguageToLegacy(
	mode: string | null | undefined,
	value: string | null | undefined
): string | null {
	if (mode === 'explicit') return value ?? null;
	if (mode === 'original') return 'original';
	return null;
}

let legacyMetadataLanguageWarned = false;

/** Log once per process that the legacy single-string override is deprecated. */
export function warnLegacyMetadataLanguage(source: string): void {
	if (legacyMetadataLanguageWarned) return;
	legacyMetadataLanguageWarned = true;
	logger.warn(
		{ source },
		'metadataLanguage is deprecated; use metadataLanguageMode/metadataLanguageValue'
	);
}

const MOVIE_APPEND_TO_RESPONSE =
	'credits,videos,images,recommendations,similar,watch/providers,release_dates,keywords';
const TV_APPEND_TO_RESPONSE =
	'credits,videos,images,recommendations,similar,watch/providers,content_ratings,keywords';

/**
 * Build a details request path with URLSearchParams so every param is encoded
 * exactly once (no manual `&language=` string interpolation).
 */
function buildDetailsPath(base: string, appendToResponse: string, language: string | null): string {
	// include_image_language is derived from the effective language inside
	// tmdb.fetch so images localize with the rest of the response.
	const params = new URLSearchParams({
		append_to_response: appendToResponse
	});
	if (language) params.set('language', language);
	return `${base}?${params.toString()}`;
}

/** Build an episode request path, with an encoded language param when given. */
function buildEpisodePath(
	tmdbId: number,
	seasonNumber: number,
	episodeNumber: number,
	language: string | null
): string {
	const base = `/tv/${tmdbId}/season/${seasonNumber}/episode/${episodeNumber}`;
	if (!language) return base;
	return `${base}?${new URLSearchParams({ language }).toString()}`;
}

export async function refreshMovieMetadata(movieId: string): Promise<void> {
	const [movie] = await db
		.select({
			tmdbId: movies.tmdbId,
			metadataLanguageMode: movies.metadataLanguageMode,
			metadataLanguageValue: movies.metadataLanguageValue,
			originalLanguage: movies.originalLanguage
		})
		.from(movies)
		.where(eq(movies.id, movieId));

	if (!movie) return;

	const lang = await resolveLanguage(
		movie.metadataLanguageMode,
		movie.metadataLanguageValue,
		`/movie/${movie.tmdbId}`,
		{
			originalLanguage: movie.originalLanguage,
			onProbed: async (probed) => {
				await db.update(movies).set({ originalLanguage: probed }).where(eq(movies.id, movieId));
				logger.info({ movieId, originalLanguage: probed }, 'Backfilled movie original_language');
			}
		}
	);

	try {
		const details = await tmdb.fetch(
			buildDetailsPath(`/movie/${movie.tmdbId}`, MOVIE_APPEND_TO_RESPONSE, lang)
		);

		const d = details as Record<string, unknown>;
		const updateData: Record<string, unknown> = {};

		if (typeof d.title === 'string') updateData.title = d.title;
		if (typeof d.original_title === 'string') updateData.originalTitle = d.original_title;
		updateData.originalLanguage = (d.original_language as string) || null;
		if (typeof d.overview === 'string') updateData.overview = d.overview;
		if (typeof d.poster_path === 'string') updateData.posterPath = d.poster_path;
		if (typeof d.backdrop_path === 'string') updateData.backdropPath = d.backdrop_path;
		if (typeof d.runtime === 'number') updateData.runtime = d.runtime;
		if (typeof d.release_date === 'string') updateData.releaseDate = d.release_date;

		const rawYear = d.release_date as string | undefined;
		if (rawYear) {
			const year = parseInt(rawYear.substring(0, 4), 10);
			if (!isNaN(year)) updateData.year = year;
		}

		const genres = d.genres as Array<{ name?: string }> | undefined;
		if (genres) {
			updateData.genres = genres.map((g) => g.name).filter(Boolean);
		}

		const adult = d.adult as boolean | undefined;
		if (typeof adult === 'boolean') updateData.adult = adult;

		const belongsToCollection = d.belongs_to_collection as
			{ id: number; name: string } | null | undefined;
		if (belongsToCollection !== undefined) {
			updateData.tmdbCollectionId = belongsToCollection?.id ?? null;
			updateData.collectionName = belongsToCollection?.name ?? null;
		}

		if (Object.keys(updateData).length > 0) {
			await db.update(movies).set(updateData).where(eq(movies.id, movieId));
			logger.info({ movieId, fields: Object.keys(updateData) }, 'Refreshed movie metadata');
		}
	} catch (err) {
		logger.error({ movieId, err }, 'Failed to refresh movie metadata');
	}
}

export async function refreshSeriesMetadata(seriesId: string): Promise<void> {
	const [s] = await db
		.select({
			tmdbId: series.tmdbId,
			metadataLanguageMode: series.metadataLanguageMode,
			metadataLanguageValue: series.metadataLanguageValue,
			originalLanguage: series.originalLanguage,
			episodeOrdering: series.episodeOrdering
		})
		.from(series)
		.where(eq(series.id, seriesId));

	if (!s) return;

	// Season and episode numbers of the rows are TMDB's own only while the
	// series is stored in TMDB's order. In an episode group or an external
	// order the same number can be another season or episode at TMDB.
	const numbersAreTmdbs = s.episodeOrdering === 'tmdb';

	let probedOriginalLanguage: string | null = null;
	const lang = await resolveLanguage(
		s.metadataLanguageMode,
		s.metadataLanguageValue,
		`/tv/${s.tmdbId}`,
		{
			originalLanguage: s.originalLanguage,
			onProbed: async (probed) => {
				probedOriginalLanguage = probed;
				await db.update(series).set({ originalLanguage: probed }).where(eq(series.id, seriesId));
				logger.info({ seriesId, originalLanguage: probed }, 'Backfilled series original_language');
			}
		}
	);
	// The probed value (when the persisted one was null) is also the best hint
	// for the episode original-language fallback below.
	const seriesOriginalLanguage = s.originalLanguage ?? probedOriginalLanguage;

	try {
		const details = await tmdb.fetch(
			buildDetailsPath(`/tv/${s.tmdbId}`, TV_APPEND_TO_RESPONSE, lang)
		);

		const d = details as Record<string, unknown>;
		const updateData: Record<string, unknown> = {};

		if (typeof d.name === 'string') updateData.title = d.name;
		if (typeof d.original_name === 'string') updateData.originalTitle = d.original_name;
		updateData.originalLanguage = (d.original_language as string) || null;
		if (typeof d.overview === 'string') updateData.overview = d.overview;
		if (typeof d.poster_path === 'string') updateData.posterPath = d.poster_path;
		if (typeof d.backdrop_path === 'string') updateData.backdropPath = d.backdrop_path;
		if (typeof d.status === 'string') updateData.status = d.status;

		const networks = d.networks as Array<{ name?: string }> | undefined;
		if (networks) {
			updateData.network =
				networks
					.map((n) => n.name)
					.filter(Boolean)
					.join(', ') || null;
		}

		const rawYear = d.first_air_date as string | undefined;
		if (rawYear) {
			const year = parseInt(rawYear.substring(0, 4), 10);
			if (!isNaN(year)) updateData.year = year;
		}
		if (typeof d.first_air_date === 'string') updateData.firstAirDate = d.first_air_date;

		// Season air dates drive `{SeasonYear}`. They were only written when the
		// series was matched, so a season that was upcoming then stayed empty
		// forever even though this response already carries the whole list.
		const seasonList = d.seasons as
			Array<{ season_number?: number; air_date?: string | null }> | undefined;
		if (Array.isArray(seasonList) && numbersAreTmdbs) {
			for (const seasonInfo of seasonList) {
				if (typeof seasonInfo.season_number !== 'number') continue;
				await db
					.update(seasons)
					.set({ airDate: seasonInfo.air_date ?? null })
					.where(
						and(eq(seasons.seriesId, seriesId), eq(seasons.seasonNumber, seasonInfo.season_number))
					);
			}
		}

		const genres = d.genres as Array<{ name?: string }> | undefined;
		if (genres) {
			updateData.genres = genres.map((g) => g.name).filter(Boolean);
		}

		const adult = d.adult as boolean | undefined;
		if (typeof adult === 'boolean') updateData.adult = adult;

		if (Object.keys(updateData).length > 0) {
			await db.update(series).set(updateData).where(eq(series.id, seriesId));
			logger.info({ seriesId, fields: Object.keys(updateData) }, 'Refreshed series metadata');
		}

		const tmdbSeasonNumbers = (Array.isArray(seasonList) ? seasonList : [])
			.map((seasonInfo) => seasonInfo.season_number)
			.filter((seasonNumber): seasonNumber is number => typeof seasonNumber === 'number');
		await refreshEpisodeMetadata(
			seriesId,
			s.tmdbId,
			lang,
			seriesOriginalLanguage,
			numbersAreTmdbs ? null : await fetchTmdbNumbering(s.tmdbId, tmdbSeasonNumbers)
		);
	} catch (err) {
		logger.error({ seriesId, err }, 'Failed to refresh series metadata');
	}
}

/** Where TMDB lists an episode: its own season and episode number, by TMDB episode id. */
type TmdbNumbering = Map<number, { seasonNumber: number; episodeNumber: number }>;

/**
 * Read TMDB's own numbering of a series from its season listings, one
 * request per season. A season that cannot be read is left out, and its
 * episodes are then not refreshed.
 */
async function fetchTmdbNumbering(tmdbId: number, seasonNumbers: number[]): Promise<TmdbNumbering> {
	const numbering: TmdbNumbering = new Map();
	for (const seasonNumber of seasonNumbers) {
		try {
			const season = (await tmdb.fetch(`/tv/${tmdbId}/season/${seasonNumber}`)) as {
				episodes?: Array<{ id?: number; episode_number?: number }>;
			};
			for (const listed of season.episodes ?? []) {
				if (typeof listed.id === 'number' && typeof listed.episode_number === 'number') {
					numbering.set(listed.id, { seasonNumber, episodeNumber: listed.episode_number });
				}
			}
		} catch (err) {
			logger.warn(
				{ tmdbId, seasonNumber, err },
				'Could not read a TMDB season listing; its episodes are not refreshed'
			);
		}

		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return numbering;
}

/**
 * Refresh title, overview, air date and runtime of every episode row.
 *
 * TMDB serves an episode under its own season and episode number. Those are
 * the numbers of the row only while the series is stored in TMDB's order;
 * for any other order `tmdbNumbering` says where each row's episode is, and
 * a row whose episode it does not know is left as it is. Season listings and
 * episodes are cached apart, so after TMDB has renumbered a season an answer
 * can be about another episode than the listing says: such an answer is not used.
 */
async function refreshEpisodeMetadata(
	seriesId: string,
	tmdbId: number,
	language: string | null,
	originalLanguage: string | null,
	tmdbNumbering: TmdbNumbering | null
): Promise<void> {
	const epList = await db
		.select({
			id: episodes.id,
			tmdbId: episodes.tmdbId,
			seasonNumber: episodes.seasonNumber,
			episodeNumber: episodes.episodeNumber
		})
		.from(episodes)
		.where(eq(episodes.seriesId, seriesId));

	let skipped = 0;
	for (const row of epList) {
		const ep = tmdbNumbering
			? row.tmdbId === null
				? undefined
				: tmdbNumbering.get(row.tmdbId)
			: { seasonNumber: row.seasonNumber, episodeNumber: row.episodeNumber };
		if (!ep) {
			skipped++;
			continue;
		}
		const isAnotherEpisode = (answer: Record<string, unknown>) =>
			tmdbNumbering !== null && answer.id !== row.tmdbId;

		try {
			const epDetails = await tmdb.fetch(
				buildEpisodePath(tmdbId, ep.seasonNumber, ep.episodeNumber, language)
			);
			const ed = epDetails as Record<string, unknown>;
			if (isAnotherEpisode(ed)) {
				skipped++;
				continue;
			}
			const epUpdate: Record<string, unknown> = {};

			let name = typeof ed.name === 'string' ? ed.name : undefined;
			let overview = typeof ed.overview === 'string' ? ed.overview.trim() : '';

			// TMDB synthesizes "Episode N"-style names in the requested language
			// when no real translation exists (e.g. German "Folge 4"). Those are
			// not translations - fall back to the series' original-language data
			// rather than clobbering the real title.
			const needsFallback = name === undefined || isGeneratedEpisodeTitle(name);
			let fallbackLanguage: string | null | undefined;
			if (needsFallback) {
				if (originalLanguage !== null) {
					// Refetch in the series' original language - the authoritative
					// title source - unless the primary request already used it (then
					// the response we have IS the original-language data).
					fallbackLanguage = originalLanguage === language ? undefined : originalLanguage;
				} else if (language !== null) {
					// Original language genuinely unknown - retry unlocalized.
					fallbackLanguage = null;
				}
				// language === null && originalLanguage === null: the primary request
				// had no explicit language, so a retry would return the same data.
			}

			if (fallbackLanguage !== undefined) {
				try {
					const original = (await tmdb.fetch(
						buildEpisodePath(tmdbId, ep.seasonNumber, ep.episodeNumber, fallbackLanguage)
					)) as Record<string, unknown>;
					const originalName = typeof original.name === 'string' ? original.name : undefined;
					if (
						originalName &&
						!isGeneratedEpisodeTitle(originalName) &&
						!isAnotherEpisode(original)
					) {
						name = originalName;
						if (!overview && typeof original.overview === 'string') {
							overview = original.overview.trim();
						}
					}
				} catch {
					// keep localized data if the fallback request fails
				}
			}

			if (name !== undefined && !isGeneratedEpisodeTitle(name)) epUpdate.title = name;
			if (overview) epUpdate.overview = overview;

			if (typeof ed.air_date === 'string' && ed.air_date) epUpdate.airDate = ed.air_date;
			if (typeof ed.runtime === 'number') epUpdate.runtime = ed.runtime;

			if (Object.keys(epUpdate).length > 0) {
				await db.update(episodes).set(epUpdate).where(eq(episodes.id, row.id));
			}
		} catch {
			// skip individual episode failures
		} finally {
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}

	logger.info({ seriesId, episodeCount: epList.length, skipped }, 'Refreshed episode metadata');
}
