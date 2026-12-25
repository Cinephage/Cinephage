/**
 * Reading the pages of Addic7ed: it has no API.
 */

import * as cheerio from 'cheerio';

/** The languages as the site writes them, and what they are called in Cinephage. */
export const ADDIC7ED_LANGUAGES: Record<string, string> = {
	Albanian: 'sq',
	Arabic: 'ar',
	Armenian: 'hy',
	Azerbaijani: 'az',
	Bengali: 'bn',
	Bosnian: 'bs',
	Bulgarian: 'bg',
	Català: 'ca',
	'Chinese (Simplified)': 'zh-Hans',
	'Chinese (Traditional)': 'zh-Hant',
	Croatian: 'hr',
	Czech: 'cs',
	Danish: 'da',
	Dutch: 'nl',
	English: 'en',
	Estonian: 'et',
	Euskera: 'eu',
	Finnish: 'fi',
	French: 'fr',
	'French (Canadian)': 'fr-CA',
	Galego: 'gl',
	German: 'de',
	Greek: 'el',
	Hebrew: 'he',
	Hindi: 'hi',
	Hungarian: 'hu',
	Icelandic: 'is',
	Indonesian: 'id',
	Italian: 'it',
	Japanese: 'ja',
	Kannada: 'kn',
	Korean: 'ko',
	Latvian: 'lv',
	Lithuanian: 'lt',
	Macedonian: 'mk',
	Malay: 'ms',
	Malayalam: 'ml',
	Marathi: 'mr',
	Norwegian: 'no',
	Persian: 'fa',
	Polish: 'pl',
	Portuguese: 'pt',
	'Portuguese (Brazilian)': 'pt-BR',
	Romanian: 'ro',
	Russian: 'ru',
	'Serbian (Cyrillic)': 'sr',
	'Serbian (Latin)': 'sr',
	Sinhala: 'si',
	Slovak: 'sk',
	Slovenian: 'sl',
	Spanish: 'es',
	'Spanish (Argentina)': 'es-419',
	'Spanish (Latin America)': 'es-419',
	'Spanish (Spain)': 'es',
	Swedish: 'sv',
	Tagalog: 'tl',
	Tamil: 'ta',
	Telugu: 'te',
	Thai: 'th',
	Turkish: 'tr',
	Ukrainian: 'uk',
	Vietnamese: 'vi',
	Welsh: 'cy'
};

/** An episode as the site names it: "Fallout (2024) - 02x08 - The Strip". */
export interface EpisodeName {
	show: string;
	season: number;
	episode: number;
}

export interface EpisodeLink extends EpisodeName {
	/** Path of the page of the episode. */
	path: string;
}

export interface EpisodeSubtitle {
	language: string;
	/** The releases it is timed for, e.g. "NTb+playWEB". */
	version: string;
	downloadPath: string;
	isHearingImpaired: boolean;
	downloads?: number;
	uploader?: string;
}

export interface EpisodePage extends EpisodeName {
	subtitles: EpisodeSubtitle[];
}

function parseEpisodeName(text: string): EpisodeName | null {
	const match = text.trim().match(/^(.+?) - (\d+)x(\d+)(?=\s|$)/);
	return match ? { show: match[1], season: Number(match[2]), episode: Number(match[3]) } : null;
}

/** The episodes that a search lists. */
export function parseEpisodeLinks(html: string): EpisodeLink[] {
	const $ = cheerio.load(html);
	return $('a[href*="serie/"]')
		.toArray()
		.flatMap((element) => {
			const name = parseEpisodeName($(element).text());
			// They are relative to the root of the site.
			const path = `/${$(element).attr('href')!.replace(/^\/+/, '')}`;
			return name && path.startsWith('/serie/') ? [{ ...name, path }] : [];
		});
}

/** The page of an episode, or null when `html` is another page. */
export function parseEpisodePage(html: string): EpisodePage | null {
	const $ = cheerio.load(html);
	const name = parseEpisodeName($('.titulo').first().text());
	if (!name) return null;

	const subtitles: EpisodeSubtitle[] = [];
	// A table for each version, with a row for each language that it is in.
	$('td.NewsTitle').each((_, title) => {
		const version = $(title)
			.text()
			.match(/^\s*Version\s+(.*?)\s*,\s*Duration/s)?.[1];
		if (version === undefined) return;
		const table = $(title).closest('table');
		const uploader = table.find('a[href^="/user/"]').first().text().trim() || undefined;

		table.find('td.language').each((_, cell) => {
			const language = ADDIC7ED_LANGUAGES[$(cell).text().trim()];
			const row = $(cell).closest('tr');
			// A translation in progress reads "45.20% Completed".
			const isComplete = /^\s*Completed/.test(row.find('b').first().text());
			// With later corrections when there are some, or as it was uploaded.
			const downloadPath =
				row.find('a[href^="/updated/"]').attr('href') ??
				row.find('a[href^="/original/"]').attr('href');
			if (!language || !isComplete || !downloadPath) return;

			const details = row.next('tr').find('.newsDate');
			const downloads = details.text().match(/(\d+)\s+Downloads/)?.[1];
			subtitles.push({
				language,
				version,
				downloadPath,
				isHearingImpaired: details.find('img[title="Hearing Impaired"]').length > 0,
				downloads: downloads === undefined ? undefined : Number(downloads),
				uploader
			});
		});
	});
	return { ...name, subtitles };
}
