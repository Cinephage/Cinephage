/**
 * Titles TMDB knows a work by, for a file named in another script.
 *
 * TMDB finds "Безумный Макс" but answers with the name in the metadata language
 * and the original one, "Mad Max" both, which cannot be compared with the file.
 */
import { tmdb, type SearchResult } from '#lib/server/tmdb.js';
import { createChildLogger } from '#lib/logging/index.js';
import { normalizeTitleForMatch } from './title-matching.js';

const logger = createChildLogger({ logDomain: 'scans' as const });

/** Each result costs two requests, and the right one is among the first. */
const MAX_RESULTS = 5;
const NOT_LATIN = /(?!\p{Script=Latin})\p{L}/u;

/**
 * For each search result (by TMDB id) known by exactly this title, the title.
 *
 * Only an exact title counts: titles in Chinese or Japanese are so short that a
 * sequel, "美国队长4" for "美国队长3", is already similar enough to be accepted.
 */
export async function findKnownTitles(
	title: string,
	year: number | undefined,
	results: SearchResult['results'],
	mediaType: 'movie' | 'tv'
): Promise<Map<number, string>> {
	const known = new Map<number, string>();
	if (!NOT_LATIN.test(title)) return known;

	const wanted = normalizeTitleForMatch(title);
	const candidates = results.slice(0, MAX_RESULTS);
	const alreadyFound = candidates.some(
		(result) =>
			[result.title, result.name, result.original_title, result.original_name].some(
				(name) => name && normalizeTitleForMatch(name) === wanted
			) && !isOtherYear(year, result)
	);
	if (alreadyFound) return known;

	await Promise.all(
		candidates.map(async (result) => {
			const titles = await fetchTitles(result.id, mediaType);
			const match = titles.find((name) => normalizeTitleForMatch(name) === wanted);
			if (match) known.set(result.id, match);
		})
	);
	return known;
}

/** Another work of that name: "Чернобыль" is a Russian series as well as the one of 2019. */
function isOtherYear(year: number | undefined, result: SearchResult['results'][number]): boolean {
	const resultYear = parseInt(result.release_date || result.first_air_date || '');
	return !!year && !!resultYear && Math.abs(year - resultYear) > 1;
}

async function fetchTitles(tmdbId: number, mediaType: 'movie' | 'tv'): Promise<string[]> {
	const isMovie = mediaType === 'movie';
	const answers = await Promise.allSettled([
		isMovie
			? tmdb.getMovieAlternateTitles(tmdbId).then(({ titles }) => titles)
			: tmdb.getTvAlternateTitles(tmdbId).then(({ results }) => results),
		(isMovie ? tmdb.getMovieTranslations(tmdbId) : tmdb.getTvTranslations(tmdbId)).then(
			({ translations }) =>
				translations?.map(({ data }) => ({ title: data?.title || data?.name || '' }))
		)
	]);

	return answers.flatMap((answer) => {
		if (answer.status === 'fulfilled') return (answer.value ?? []).map(({ title }) => title);
		logger.warn({ err: answer.reason, tmdbId, mediaType }, '[KnownTitles] Failed to fetch titles');
		return [];
	});
}
