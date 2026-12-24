/**
 * Gestdown API Types
 *
 * Gestdown is a TV subtitle database (Addic7ed proxy).
 * API v4: https://api.gestdown.info
 */

/** Gestdown show search response */
export interface GestdownShowResponse {
	shows?: GestdownShow[];
}

/** Gestdown show */
export interface GestdownShow {
	id: string;
	name: string;
	nbSeasons?: number;
	seasons?: number[];
	tvDbId?: number | null;
	tmdbId?: number;
	slug?: string;
}

/** Gestdown v4 season subtitle response (GET /shows/{id}/{season}/{lang}) */
export interface GestdownSeasonResponse {
	episodes?: GestdownEpisode[];
	seasonPacks?: unknown[];
}

/** Gestdown episode with nested subtitles */
export interface GestdownEpisode {
	subtitles: GestdownSubtitle[];
	season: number;
	number: number;
	title: string;
	show: string;
	discovered?: string;
}

/** Gestdown subtitle entry (v4 format) */
export interface GestdownSubtitle {
	subtitleId: string;
	version?: string;
	language: string;
	downloadUri: string;
	completed?: boolean;
	hearingImpaired?: boolean;
	hd?: boolean;
	corrected?: boolean;
	downloadCount?: number;
	source?: string;
	qualities?: string[];
	release?: string | null;
	discovered?: string;
}

/**
 * The languages of Gestdown (those of Addic7ed), each with the tags that the site
 * keeps its subtitles under. The first tag that has some answers for the language:
 * Spanish, for one, is mostly there as such, at times only as that of Spain.
 */
export const GESTDOWN_LANGUAGES: Record<string, readonly string[]> = {
	...Object.fromEntries(
		(
			'en de it nl pl ru ar he tr el hu ro cs sv da fi no ja ko vi th id fa hi uk bg hr sk sl et ' +
			'lv lt az bn bs ca cy eu gl hy is kn mk ml mr ms si sq ta te'
		)
			.split(' ')
			.map((tag) => [tag, [tag]])
	),
	es: ['es', 'es-ES', 'es-419'],
	'es-419': ['es-419', 'es-AR'],
	fr: ['fr', 'fr-CA'],
	'fr-CA': ['fr-CA'],
	pt: ['pt', 'pt-BR'],
	'pt-BR': ['pt-BR'],
	sr: ['sr', 'sr-Latn', 'sr-Cyrl'],
	tl: ['fil'],
	zh: ['zh-Hans', 'zh-Hant'],
	'zh-Hans': ['zh-Hans'],
	'zh-Hant': ['zh-Hant']
};

/** What the variants that Cinephage does not tell apart are called in it. */
export const GESTDOWN_VARIANTS: Record<string, string> = {
	'es-ES': 'es',
	'es-AR': 'es-419',
	'sr-Latn': 'sr',
	'sr-Cyrl': 'sr',
	fil: 'tl'
};
