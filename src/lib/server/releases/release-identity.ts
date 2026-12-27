/**
 * Canonical release→target identity matching.
 *
 * One implementation shared by the grab-time IdentityStage, the automatic
 * search filters, and arr release pushes. Never hand-compare release titles
 * to library titles anywhere else - substring containment in particular is
 * forbidden: "halloween" is contained in "detective conan the bride of
 * halloween" and caused wrong-target imports.
 *
 * Identity is established ONLY by:
 *   1. exact equality of the normalized title, or
 *   2. Levenshtein similarity ≥ threshold (default 0.7), or
 *   3. an explicit external-ID match (handled by callers that have indexer
 *      IDs; this module arbitrates titles only)
 * plus year agreement whenever both sides carry a year.
 *
 * Token containment is deliberately NOT identity evidence ("Blade" vs
 * "Blade Runner", "Halloween" vs "The Bride of Halloween"). The restricted
 * containment helper below exists only so interactive search can keep
 * displaying plausible-but-unconfirmed releases; it must never gate
 * acquisition.
 */

import type { ParsedRelease } from '#lib/server/indexers/parser/types.js';
import { calculateTitleSimilarity } from '#lib/server/library/title-matching.js';

const LEADING_ARTICLES = new Set(['the', 'a', 'an']);

/**
 * Split a title into comparison tokens: lowercase, diacritics folded,
 * non-alphanumerics as separators, leading articles dropped.
 */
export function titleTokens(input: string): string[] {
	const normalized = (input ?? '')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.normalize('NFKC')
		.toLowerCase();
	const tokens = normalized.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 0);
	while (tokens.length > 0 && LEADING_ARTICLES.has(tokens[0])) {
		tokens.shift();
	}
	return tokens;
}

/** Normalize a title to its de-punctuated comparison form ("The Foo-Bar" → "foobar"). */
export function normalizeIdentityTitle(input: string): string {
	return titleTokens(input).join('');
}

export type IdentityYearMode =
	| 'strict'
	/** Season packs carry the season's air year, which can be later than the series' first-air year. */
	| 'forward-drift'
	/** Skip year arbitration entirely (caller has no usable year). */
	| 'none';

export interface ReleaseIdentityInput {
	/** Parsed release title (scene name cleaned of quality/group tokens). */
	releaseTitle: string;
	/** Year parsed from the release name, if any. */
	releaseYear?: number;
	/** Target title candidates: canonical title, original title, alternates. */
	targetTitles: string[];
	/** Movie release year or series first-air year. */
	targetYear?: number;
	yearMode?: IdentityYearMode;
	/** See hasReleaseEvidence(): lets more forms of a second name count. */
	hasEvidence?: boolean;
	/** Levenshtein similarity threshold (default 0.7). */
	minimumSimilarity?: number;
}

export interface ReleaseIdentityMatch {
	matched: boolean;
	/** How the best candidate matched, when matched. */
	method: 'exact' | 'similarity' | 'none';
	bestSimilarity: number;
	/** Machine-readable failure reason, when not matched. */
	reason?: 'title_mismatch' | 'year_mismatch' | 'no_candidates';
	/** The candidate that produced the best score. */
	bestCandidate?: string;
}

function yearsAgree(
	releaseYear: number | undefined,
	targetYear: number | undefined,
	mode: IdentityYearMode
): boolean {
	if (mode === 'none') return true;
	if (!releaseYear || !targetYear) return true; // missing evidence is not a mismatch; caller policy decides
	if (mode === 'forward-drift') return releaseYear >= targetYear - 1;
	return Math.abs(releaseYear - targetYear) <= 1;
}

const DEFAULT_MINIMUM_SIMILARITY = 0.7;

function titleSimilarity(a: string, b: string): number {
	const left = normalizeIdentityTitle(a);
	const right = normalizeIdentityTitle(b);
	if (left.length === 0 || right.length === 0) return 0;
	return left === right ? 1 : calculateTitleSimilarity(left, right);
}

const MOVIE_WORDS = new Set(['movie', 'film', 'gekijouban', 'gekijoban']);

/** Release details at the end of a name: "Your Name [Dual Audio][x265]", "Your Name (". */
function dropTrailingDetails(name: string): string {
	return name
		.trim()
		.replace(/(?<=.)(?:(?:\[[^[\]]*(?:\]\s*)?)+|\([^()]*)$/, '')
		.trim();
}

/** "Demon Slayer Infinity Castle" continues "Demon Slayer": another work, not another name. */
function continuesTitle(name: string, title: string): boolean {
	const nameTokens = titleTokens(name);
	const tokens = titleTokens(title);
	return (
		tokens.length > 0 &&
		nameTokens.length > tokens.length &&
		tokens.every((token, index) => nameTokens[index] === token)
	);
}

/** "Shokugeki no Souma: Shin no Sara": a known title, then a subtitle of its own. */
function addsSubtitle(name: string, targetTitles: string[]): boolean {
	const main = name.split(/:\s|\s[-–—]\s/)[0];
	return (
		main !== name &&
		targetTitles.some((title) => normalizeIdentityTitle(main) === normalizeIdentityTitle(title))
	);
}

const ROMAJI_WORD =
	/^(?:(?:[kstp](?=[kstpc]))?(?:[kgnhbpmrj]y|sh|ch|ts|[kgsztdnhbpmyrwjf])?[aeiou]|n(?![aeiouy]))+$/;
const ROMAJI_SPELLING = /ts|sh|ch|[kgnhbpmr]y|ou|uu/;
const ROMAJI_PARTICLES = new Set(['no', 'ni', 'wa', 'wo', 'ga', 'kara']);

/**
 * Whether a name reads as a Japanese title in Latin letters ("Shingeki no
 * Kyojin"), hence as a translation of the English name beside it and not as a
 * qualifier. An arc ("Mugen Ressha-hen") is a qualifier in Japanese too.
 */
function isRomajiTitle(name: string): boolean {
	const tokens = titleTokens(name);
	if (tokens.length < 2 || tokens.includes('hen')) return false;
	const joinedByParticle = tokens.some(
		(token, index) =>
			index > 0 &&
			index < tokens.length - 1 &&
			ROMAJI_PARTICLES.has(token) &&
			tokens[index - 1].length > 2 &&
			ROMAJI_WORD.test(tokens[index - 1])
	);
	if (joinedByParticle) return true;

	// Japanese titles borrow words too: "Tensei Shitara Slime Datta Ken".
	const romaji = tokens.filter((token) => ROMAJI_WORD.test(token));
	const enough =
		romaji.length === tokens.length ||
		(romaji.length >= 3 && romaji.length * 3 >= tokens.length * 2);
	return enough && romaji.some((token) => ROMAJI_SPELLING.test(token));
}

/**
 * Whether a release says more than a title about what it is: a season or an
 * episode for a series (a film of the franchise has none), a year for a movie.
 */
export function hasReleaseEvidence(
	parsed: Pick<ParsedRelease, 'episode' | 'year'>,
	mediaType: 'movie' | 'tv'
): boolean {
	if (mediaType === 'movie') return parsed.year !== undefined;
	const episode = parsed.episode;
	return episode?.season !== undefined || !!episode?.seasons?.length || !!episode?.episodes?.length;
}

/**
 * The names a release title gives the media, the whole title first.
 *
 * Releases often carry two names: "Оригинал / Original", "Romaji | English",
 * "Original AKA English" or "Romaji (English)". A library title is usually only
 * one of them, so comparing the joined string fails on the other name.
 *
 * What stands in parentheses is not always a second name, so:
 *   - the name before them counts only when they hold a known title of the target
 *     too: "Ghost in the Shell (Stand Alone Complex)" is not "Ghost in the Shell".
 *     A romaji title counts as one when the release has evidence of its own:
 *     "Attack on Titan (Shingeki no Kyojin) S01";
 *   - a single word inside them ("Detective Conan (Halloween)") counts only when
 *     the name before them is a known title of the target too;
 *   - neither counts when the name before them continues a known title: "Attack on
 *     Titan The Last Attack (Shingeki no Kyojin)" is a film of that series. A
 *     season can have a subtitle too, and then the release has a season or an
 *     episode: "Shokugeki no Souma: Shin no Sara (Food Wars!) S04".
 * And when one name says it is a movie, a name that does not say so is only the
 * franchise: "Kimetsu no Yaiba the Movie (Demon Slayer)".
 */
export function releaseTitleNames(
	releaseTitle: string,
	targetTitles: string[],
	{ hasEvidence = false, minimumSimilarity = DEFAULT_MINIMUM_SIMILARITY } = {}
): string[] {
	const names: string[] = [];

	const joined = releaseTitle.split(/\s+(?:\/|\||aka)\s+/i);
	if (joined.length > 1) names.push(...joined.map(dropTrailingDetails));

	const parenthesized = dropTrailingDetails(releaseTitle).match(/^([^()]+)\(([^()]+)\)$/);
	if (parenthesized) {
		const [before, inside] = [parenthesized[1].trim(), parenthesized[2].trim()];
		const isTargetTitle = (name: string) =>
			targetTitles.some((target) => titleSimilarity(name, target) >= minimumSimilarity);
		const beforeIsTarget = isTargetTitle(before);

		if (
			beforeIsTarget ||
			(hasEvidence && addsSubtitle(before, targetTitles)) ||
			!targetTitles.some((target) => continuesTitle(before, target))
		) {
			if (beforeIsTarget || titleTokens(inside).length > 1) names.push(inside);
			if (isTargetTitle(inside) || (hasEvidence && isRomajiTitle(inside))) names.push(before);
		}
	}

	const saysMovie = (name: string) => titleTokens(name).some((token) => MOVIE_WORDS.has(token));
	const wholeSaysMovie = saysMovie(releaseTitle);
	return [
		...new Set([
			releaseTitle.trim(),
			...names.filter((name) => name.length > 0 && (!wholeSaysMovie || saysMovie(name)))
		])
	].filter((name) => name.length > 0);
}

/**
 * Decide whether a release title refers to the target media.
 *
 * Year arbitration runs only when both sides carry a year. When the release
 * carries no year the title decides alone - callers enforcing stricter
 * evidence rules (e.g. automatic movie grabs) must treat a missing year as
 * insufficient separately.
 */
export function matchReleaseToTarget(input: ReleaseIdentityInput): ReleaseIdentityMatch {
	const candidates = input.targetTitles
		.map((title) => title.trim())
		.filter((title) => title.length > 0);
	if (candidates.length === 0) {
		return { matched: false, method: 'none', bestSimilarity: 0, reason: 'no_candidates' };
	}

	const minimumSimilarity = input.minimumSimilarity ?? DEFAULT_MINIMUM_SIMILARITY;

	// Each name of a dual-named release is compared on its own, after the whole
	// title. A "/" without spaces around it splits here too ("Сталкер/Stalker").
	const releaseCandidates = Array.from(
		new Set([
			...releaseTitleNames(input.releaseTitle, candidates, {
				hasEvidence: input.hasEvidence,
				minimumSimilarity
			}),
			...input.releaseTitle
				.split('/')
				.map((segment) => segment.trim())
				.filter((segment) => segment.length > 0)
		])
	);

	let best: ReleaseIdentityMatch = {
		matched: false,
		method: 'none',
		bestSimilarity: 0,
		reason: 'title_mismatch'
	};

	for (const candidate of candidates) {
		const candidateNorm = normalizeIdentityTitle(candidate);
		if (candidateNorm.length === 0) continue;

		for (const releaseCandidate of releaseCandidates) {
			const releaseNorm = normalizeIdentityTitle(releaseCandidate);
			if (releaseNorm.length === 0) continue;

			let similarity: number;
			let method: 'exact' | 'similarity';
			if (releaseNorm === candidateNorm) {
				similarity = 1;
				method = 'exact';
			} else {
				similarity = calculateTitleSimilarity(releaseNorm, candidateNorm);
				method = 'similarity';
			}

			if (similarity > best.bestSimilarity) {
				best = {
					matched: false,
					method,
					bestSimilarity: similarity,
					bestCandidate: candidate,
					reason: 'title_mismatch'
				};
			}
			if (similarity >= minimumSimilarity) {
				const yearMode = input.yearMode ?? 'strict';
				if (!yearsAgree(input.releaseYear, input.targetYear, yearMode)) {
					return {
						matched: false,
						method: 'none',
						bestSimilarity: similarity,
						reason: 'year_mismatch',
						bestCandidate: candidate
					};
				}
				return { matched: true, method, bestSimilarity: similarity, bestCandidate: candidate };
			}
		}
	}

	return best;
}

export interface TitleContainmentResult {
	/** True when the shorter token sequence appears contiguously inside the longer one. */
	contained: boolean;
	extraTokens: number;
}

/**
 * Restricted token containment - DISPLAY-ONLY (interactive search lists).
 * Requires the shorter side to span at least two tokens and allows at most
 * one extra token on the longer side, so "Show Name" still matches a release
 * titled "Show Name Special" in a result list, while "Halloween" can never
 * match "Detective Conan: The Bride of Halloween" (5 extra tokens) and
 * "Blade" can never match "Blade Runner" (single-token titles never contain).
 *
 * Never use this to approve an acquisition.
 */
export function matchTitleContainment(
	a: string,
	b: string,
	maxExtraTokens = 1
): TitleContainmentResult {
	const aTokens = titleTokens(a);
	const bTokens = titleTokens(b);
	const shorter = aTokens.length <= bTokens.length ? aTokens : bTokens;
	const longer = shorter === aTokens ? bTokens : aTokens;

	if (shorter.length < 2 || longer.length < shorter.length) {
		return { contained: false, extraTokens: 0 };
	}

	const extra = longer.length - shorter.length;
	if (extra === 0 || extra > maxExtraTokens) {
		return { contained: false, extraTokens: extra };
	}

	const maxStart = longer.length - shorter.length;
	for (let start = 0; start <= maxStart; start++) {
		let matches = true;
		for (let i = 0; i < shorter.length; i++) {
			if (longer[start + i] !== shorter[i]) {
				matches = false;
				break;
			}
		}
		if (matches) return { contained: true, extraTokens: extra };
	}
	return { contained: false, extraTokens: extra };
}
