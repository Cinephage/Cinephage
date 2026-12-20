import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { rootFolders } from '#lib/server/db/schema.js';
import { fetchMovieDetails, fetchSeriesDetails } from '#lib/server/library/LibraryAddService.js';
import { isLikelyAnimeMedia } from '#lib/shared/anime-classification.js';

export type DefaultRootFolderMediaType = 'movie' | 'series' | 'music';

/**
 * Default writable root folder for a new title of `mediaType`: the default
 * anime/standard root matching the title's classification when one is
 * configured, otherwise the default (or first) writable folder. Single home
 * for request approval and the stream-only add path.
 */
export async function resolveDefaultRootFolderId(
	mediaType: DefaultRootFolderMediaType,
	tmdbId: number | null
): Promise<string | null> {
	if (mediaType === 'music') {
		const musicFolders = await db
			.select({
				id: rootFolders.id,
				isDefault: rootFolders.isDefault
			})
			.from(rootFolders)
			.where(and(eq(rootFolders.mediaType, 'music'), eq(rootFolders.readOnly, false)));
		if (musicFolders.length === 0) return null;
		return (musicFolders.find((c) => c.isDefault) ?? musicFolders[0]).id;
	}

	const folderMediaType = mediaType === 'movie' ? 'movie' : 'tv';
	const candidates = await db
		.select({
			id: rootFolders.id,
			mediaSubType: rootFolders.mediaSubType,
			isDefault: rootFolders.isDefault
		})
		.from(rootFolders)
		.where(and(eq(rootFolders.mediaType, folderMediaType), eq(rootFolders.readOnly, false)));

	if (candidates.length === 0) return null;
	if (tmdbId === null) return null;

	let isAnime: boolean;
	if (mediaType === 'movie') {
		const details = await fetchMovieDetails(tmdbId);
		isAnime = isLikelyAnimeMedia({
			genres: details.genres,
			originalLanguage: details.original_language,
			originCountries: details.production_countries?.map((c) => c.iso_3166_1),
			productionCountries: details.production_countries,
			title: details.title,
			originalTitle: details.original_title
		});
	} else {
		const details = await fetchSeriesDetails(tmdbId);
		isAnime = isLikelyAnimeMedia({
			genres: details.genres,
			originalLanguage: details.original_language,
			originCountries: details.origin_country,
			productionCountries: details.production_countries,
			title: details.name,
			originalTitle: details.original_name
		});
	}

	const wantedSubType = isAnime ? 'anime' : 'standard';
	const subtypeMatch = candidates.filter((c) => c.mediaSubType === wantedSubType);
	const pool = subtypeMatch.length > 0 ? subtypeMatch : candidates;
	return (pool.find((c) => c.isDefault) ?? pool[0]).id;
}
