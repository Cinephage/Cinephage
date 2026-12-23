/**
 * Telling series of the same name apart on sites that search by title.
 *
 * Addic7ed, and Gestdown after it, tell them apart with a suffix: "The Office
 * (US)", "Fallout (2024)". The titles of a library may carry none, or be in the
 * language of the user.
 */

import type { SubtitleSearchCriteria } from '../types';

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

/**
 * The one of `names` that is the wanted series, or -1 when none is or when it
 * cannot be told which one: the subtitles of another series help nobody.
 */
export function findShowByName(names: string[], criteria: SubtitleSearchCriteria): number {
	const wanted = new Set(showTitles(criteria).map((title) => parseShowName(title).base));
	const matches = names
		.map((name, index) => ({ ...parseShowName(name), index }))
		.filter(({ base, suffix }) => {
			if (!wanted.has(base)) return false;
			// A remake of another year is another series.
			const year = suffix?.match(/^\d{4}$/) ? Number(suffix) : undefined;
			return !year || !criteria.year || Math.abs(year - criteria.year) <= 1;
		});

	const ofYear = matches.find(({ suffix }) => suffix === String(criteria.year));
	return (ofYear ?? (matches.length === 1 ? matches[0] : undefined))?.index ?? -1;
}
