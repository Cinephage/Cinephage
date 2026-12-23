/**
 * Telling series of the same name apart on sites that search by title.
 *
 * Addic7ed, and Gestdown after it, tell them apart with a suffix: "The Office
 * (US)", "Fallout (2024)". The titles of a library may carry none, or be in the
 * language of the user.
 */

import { tmdb } from '#lib/server/tmdb.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { SubtitleSearchCriteria } from '../types';

const logger = createChildLogger({ logDomain: 'subtitles' as const });

export interface ShowName {
	/** The name without its suffix, for comparison. */
	base: string;
	/** What is in the brackets at the end, lower-cased. */
	suffix?: string;
}

export function parseShowName(name: string): ShowName {
	const match = name.trim().match(/^(.+?)\s*\(([^()]*)\)$/);
	const base = (match?.[1] ?? name)
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/&/g, ' and ')
		.replace(/['’]/g, '')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
	return { base, suffix: match?.[2].trim().toLowerCase() || undefined };
}

/** The titles to look a series up by, the one of the library first. */
export function showTitles(criteria: SubtitleSearchCriteria): string[] {
	const titles = [criteria.seriesTitle || criteria.title, criteria.originalTitle];
	const seen = new Set<string>();
	return titles.filter((title): title is string => {
		// The sites know series by their Latin titles only.
		if (!title || !/\p{Script=Latin}|\d/u.test(title)) return false;
		const { base } = parseShowName(title);
		if (!base || seen.has(base)) return false;
		seen.add(base);
		return true;
	});
}

/** The country that a suffix names, as TMDB writes it. */
function countryOf(suffix: string | undefined): string | undefined {
	if (!suffix?.match(/^[a-z]{2}$/)) return undefined;
	return suffix === 'uk' ? 'GB' : suffix.toUpperCase();
}

/** Where the wanted series is from, or undefined when that is not known. */
async function countriesOf(criteria: SubtitleSearchCriteria): Promise<string[] | undefined> {
	for (const title of showTitles(criteria)) {
		const country = countryOf(parseShowName(title).suffix);
		if (country) return [country];
	}
	if (!criteria.tmdbId) return undefined;
	try {
		const { origin_country: countries } = await tmdb.getTVShow(criteria.tmdbId);
		return countries?.length ? countries : undefined;
	} catch (error) {
		logger.debug({ err: error, tmdbId: criteria.tmdbId }, 'Country of a series is unknown');
		return undefined;
	}
}

/**
 * The one of `names` that is the wanted series, or -1 when none is or when it
 * cannot be told which one: the subtitles of another series help nobody.
 */
export async function findShowByName(
	names: string[],
	criteria: SubtitleSearchCriteria
): Promise<number> {
	const wanted = new Set(showTitles(criteria).map((title) => parseShowName(title).base));
	let matches = names
		.map((name, index) => ({ ...parseShowName(name), index }))
		.filter(({ base, suffix }) => {
			if (!wanted.has(base)) return false;
			// A remake of another year is another series.
			const year = suffix?.match(/^\d{4}$/) ? Number(suffix) : undefined;
			return !year || !criteria.year || Math.abs(year - criteria.year) <= 1;
		});

	// "Ghosts (UK)" may well be the only one there is for an episode of the American one.
	if (matches.some(({ suffix }) => countryOf(suffix))) {
		const countries = await countriesOf(criteria);
		if (countries) {
			const isFrom = ({ suffix }: ShowName) => countries.includes(countryOf(suffix) ?? '');
			const ofCountry = matches.filter(isFrom);
			matches =
				ofCountry.length > 0 ? ofCountry : matches.filter((show) => !countryOf(show.suffix));
		}
	}

	const ofYear = matches.find(({ suffix }) => suffix === String(criteria.year));
	return (ofYear ?? (matches.length === 1 ? matches[0] : undefined))?.index ?? -1;
}
