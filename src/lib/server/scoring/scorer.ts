/**
 * Scorer Module
 *
 * The core scoring engine that calculates the total score for a release.
 * This is the foundation - profiles configure HOW scores are assigned,
 * but this module handles the actual calculation.
 */

import type {
	ScoringProfile,
	ScoringResult,
	MatchedFormat,
	ScoredFormat,
	ScoreBreakdown,
	ReleaseAttributes,
	CustomFormat,
	SizeValidationContext
} from './types.js';
import { evaluateFormat, matchFormats, extractAttributes } from './matcher.js';
import { getActiveFormats, readsLanguages } from './formats/registry.js';
import { ALL_HDR_FORMATS } from './formats/hdr.js';
import { BANNED_SCORE } from './types.js';
import { ReleaseParser } from '../indexers/parser/ReleaseParser.js';
import { RESOLUTION_ORDER } from '../indexers/parser/types.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'indexers' as const });

// Singleton parser instance
const parser = new ReleaseParser();

/**
 * Parse a release name and extract attributes for scoring
 */
export function parseRelease(releaseName: string): ReleaseAttributes {
	const parsed = parser.parse(releaseName);
	return extractAttributes(parsed);
}

/**
 * Calculate the total score for a release against a profile
 * @param releaseName - The release name to score
 * @param profile - The scoring profile to use
 * @param attributes - Optional pre-parsed attributes
 * @param fileSizeBytes - Optional file size in bytes for size filtering
 * @param sizeContext - Optional context for media-specific size validation
 * @param protocol - Optional protocol type (torrent, usenet, streaming) for filtering
 * @param detected - Optional formats to score instead of those that match the attributes
 */
export function scoreRelease(
	releaseName: string,
	profile: ScoringProfile,
	attributes?: ReleaseAttributes,
	fileSizeBytes?: number,
	sizeContext?: SizeValidationContext,
	protocol?: 'torrent' | 'usenet' | 'streaming',
	detected?: MatchedFormat[]
): ScoringResult {
	// 1. Extract attributes if not provided
	const attrs = attributes ?? parseRelease(releaseName);

	// 2. Match all formats against the release. This is the full detection
	//    set: required-format checks, bans and the UI all read it, so it must
	//    not be collapsed.
	const detectedFormats = detected ?? matchFormats(attrs, getActiveFormats());

	// 3. Collapse mutually exclusive formats (HDR) for scoring only. A
	//    DV+HDR10+ release is one HDR pick, not two - but collapsing the
	//    detected set would hide an HDR10+ requirement or ban.
	const scoredFormatSelection = applyMutualExclusivity(detectedFormats, profile);

	// 4. Calculate scores based on profile
	const scoredFormats = calculateFormatScores(scoredFormatSelection, profile);

	// Debug logging for scoring issues
	const formatScoresCount = Object.keys(profile.formatScores).length;
	if (formatScoresCount > 0 && formatScoresCount < 20) {
		// Only log for custom profiles (small number of format scores)
		logger.debug(
			{
				releaseName: releaseName.substring(0, 50),
				profileId: profile.id,
				profileName: profile.name,
				formatScoresCount,
				formatScoresKeys: Object.keys(profile.formatScores),
				matchedFormatIds: detectedFormats.map((f) => f.format.id),
				scoredFormatIds: scoredFormatSelection.map((f) => f.format.id),
				scoredFormats: scoredFormats.map((f) => ({
					id: f.format.id,
					name: f.format.name,
					score: f.score,
					profileHasScore: profile.formatScores[f.format.id] !== undefined
				}))
			},
			'[Scorer] Scoring release'
		);
	}

	// 5. Build score breakdown by category
	const breakdown = buildBreakdown(scoredFormats);

	// 6. Calculate total score
	const totalScore = scoredFormats.reduce((sum, f) => sum + f.score, 0);

	// 7. Check for bans. Bans are evaluated against every detected format, not
	//    the scoring selection: a banned lower-priority format (HDR10+ banned,
	//    release also has DV) must still ban the release rather than being
	//    swallowed by mutual exclusivity.
	const bannedFormats = detectedFormats.filter(
		(f) => (profile.formatScores[f.format.id] ?? 0) <= BANNED_SCORE
	);
	const isBanned = bannedFormats.length > 0;
	const bannedReasons = bannedFormats.map((f) => f.format.name);

	// 8. Check file size limits (media-specific)
	let sizeRejected = false;
	let sizeRejectionReason: string | undefined;

	if (sizeContext) {
		const sizeIsUnknown = fileSizeBytes === undefined || fileSizeBytes === 0;

		if (sizeContext.mediaType === 'movie') {
			const minSize = profile.movieMinSizeGb ?? null;
			const maxSize = profile.movieMaxSizeGb ?? null;
			const hasLimits = minSize !== null || maxSize !== null;

			if (hasLimits && sizeIsUnknown) {
				sizeRejected = true;
				sizeRejectionReason = 'Release size unknown; cannot verify against configured size limits';
			} else if (!sizeIsUnknown) {
				const fileSizeGb = fileSizeBytes! / (1024 * 1024 * 1024);
				if (minSize !== null && fileSizeGb < minSize) {
					sizeRejected = true;
					sizeRejectionReason = `Movie size ${fileSizeGb.toFixed(2)} GB is below minimum ${minSize} GB`;
				} else if (maxSize !== null && fileSizeGb > maxSize) {
					sizeRejected = true;
					sizeRejectionReason = `Movie size ${fileSizeGb.toFixed(2)} GB exceeds maximum ${maxSize} GB`;
				}
			}
		} else if (sizeContext.mediaType === 'tv') {
			const minSizeMb = profile.episodeMinSizeMb ?? null;
			const maxSizeMb = profile.episodeMaxSizeMb ?? null;
			const hasLimits = minSizeMb !== null || maxSizeMb !== null;

			if (hasLimits && sizeIsUnknown) {
				sizeRejected = true;
				sizeRejectionReason = 'Release size unknown; cannot verify against configured size limits';
			} else if (!sizeIsUnknown) {
				const fileSizeMb = fileSizeBytes! / (1024 * 1024);
				let effectiveSizeMb = fileSizeMb;

				if (sizeContext.isSeasonPack) {
					if (!sizeContext.episodeCount || sizeContext.episodeCount <= 0) {
						// Skip size validation for season packs with unknown episode count.
						// episodeCount should be fetched from TMDB in SearchOrchestrator.
						effectiveSizeMb = -1;
					} else {
						effectiveSizeMb = fileSizeMb / sizeContext.episodeCount;
					}
				}

				if (!sizeRejected && effectiveSizeMb > 0) {
					const perEp = sizeContext.isSeasonPack ? ' per episode (avg)' : '';
					if (minSizeMb !== null && effectiveSizeMb < minSizeMb) {
						sizeRejected = true;
						sizeRejectionReason = `Episode size ${effectiveSizeMb.toFixed(0)} MB${perEp} is below minimum ${minSizeMb} MB`;
					} else if (maxSizeMb !== null && effectiveSizeMb > maxSizeMb) {
						sizeRejected = true;
						sizeRejectionReason = `Episode size ${effectiveSizeMb.toFixed(0)} MB${perEp} exceeds maximum ${maxSizeMb} MB`;
					}
				}
			}
		}
	}

	// 8. Check protocol restrictions
	let protocolRejected = false;
	let protocolRejectionReason: string | undefined;

	if (protocol && profile.allowedProtocols && profile.allowedProtocols.length > 0) {
		if (!profile.allowedProtocols.includes(protocol)) {
			protocolRejected = true;
			protocolRejectionReason = `Protocol '${protocol}' not allowed. Profile accepts: ${profile.allowedProtocols.join(', ')}`;
		}
	}

	// 9. Determine if release meets minimum quality threshold
	const meetsMinimum =
		!isBanned && !sizeRejected && !protocolRejected && totalScore >= (profile.minScore ?? 0);

	// Full detection set with the profile's scores attached. Scoring used a
	// mutually-exclusive subset, so a format that was collapsed out for
	// scoring still appears here with its configured score.
	const formatScores = new Map(scoredFormats.map((f) => [f.format.id, f.score]));
	const matchedFormats: ScoredFormat[] = detectedFormats.map((mf) => ({
		format: mf.format,
		conditionResults: mf.conditionResults,
		score: formatScores.get(mf.format.id) ?? profile.formatScores[mf.format.id] ?? 0
	}));

	return {
		releaseName,
		profile: profile.name,
		resolution: attrs.resolution,
		totalScore: isBanned ? -Infinity : totalScore,
		matchedFormats,
		breakdown,
		meetsMinimum,
		isBanned,
		bannedReasons,
		sizeRejected,
		sizeRejectionReason,
		protocolRejected,
		protocolRejectionReason
	};
}

/**
 * HDR format ids in scoring priority order.
 *
 * ALL_HDR_FORMATS is already declared best-first, so this stays in sync with
 * the format definitions rather than duplicating their ids here.
 */
const HDR_PRIORITY: string[] = ALL_HDR_FORMATS.map((format) => format.id);

/**
 * Apply mutual exclusivity rules to prevent double-counting
 * For HDR: only count the highest priority HDR format
 */
function applyMutualExclusivity(
	matchedFormats: MatchedFormat[],
	_profile: ScoringProfile
): MatchedFormat[] {
	// Separate HDR formats from others
	const hdrFormats = matchedFormats.filter((mf) => mf.format.category === 'hdr');
	const otherFormats = matchedFormats.filter((mf) => mf.format.category !== 'hdr');

	// If multiple HDR formats matched, keep only the highest priority one
	if (hdrFormats.length > 1) {
		// Find the highest priority HDR format
		let bestHdr: MatchedFormat | null = null;
		let bestPriority = Infinity;

		for (const hdr of hdrFormats) {
			const priority = HDR_PRIORITY.indexOf(hdr.format.id);
			// If not in priority list, give it low priority
			const effectivePriority = priority === -1 ? 100 : priority;
			if (effectivePriority < bestPriority) {
				bestPriority = effectivePriority;
				bestHdr = hdr;
			}
		}

		return bestHdr ? [...otherFormats, bestHdr] : otherFormats;
	}

	return matchedFormats;
}

/**
 * Calculate scores for matched formats based on profile configuration
 *
 * Scores are defined per-profile. If a profile doesn't specify a score
 * for a format, that format contributes 0 to the total score.
 */
function calculateFormatScores(
	matchedFormats: MatchedFormat[],
	profile: ScoringProfile
): ScoredFormat[] {
	return matchedFormats.map((mf) => {
		// Get score from profile, default to 0 if not specified
		const score = profile.formatScores[mf.format.id] ?? 0;

		return {
			format: mf.format,
			conditionResults: mf.conditionResults,
			score
		};
	});
}

/**
 * Map format category names to breakdown keys
 * Format categories use snake_case, breakdown uses camelCase
 */
function categoryToBreakdownKey(category: string): keyof ScoreBreakdown | null {
	const mapping: Record<string, keyof ScoreBreakdown> = {
		resolution: 'resolution',
		source: 'source',
		codec: 'codec',
		audio: 'audio',
		hdr: 'hdr',
		streaming: 'streaming',
		enhancement: 'enhancement',
		banned: 'banned',
		// Map snake_case categories to camelCase breakdown keys
		release_group_tier: 'releaseGroupTier',
		// Micro and low_quality are types of release groups
		micro: 'releaseGroupTier',
		low_quality: 'releaseGroupTier'
	};
	return mapping[category] ?? null;
}

/**
 * Build score breakdown by category
 */
function buildBreakdown(scoredFormats: ScoredFormat[]): ScoreBreakdown {
	const breakdown: ScoreBreakdown = {
		resolution: { score: 0, formats: [] },
		source: { score: 0, formats: [] },
		codec: { score: 0, formats: [] },
		audio: { score: 0, formats: [] },
		hdr: { score: 0, formats: [] },
		streaming: { score: 0, formats: [] },
		releaseGroupTier: { score: 0, formats: [] },
		banned: { score: 0, formats: [] },
		enhancement: { score: 0, formats: [] }
	};

	for (const mf of scoredFormats) {
		const breakdownKey = categoryToBreakdownKey(mf.format.category);
		if (breakdownKey) {
			breakdown[breakdownKey].score += mf.score;
			breakdown[breakdownKey].formats.push(mf.format.name);
		}
	}

	return breakdown;
}

/**
 * Compare two releases and determine which is better according to a profile
 */
export function compareReleases(
	release1: string,
	release2: string,
	profile: ScoringProfile,
	attrs1?: ReleaseAttributes,
	attrs2?: ReleaseAttributes,
	size1Bytes?: number,
	size2Bytes?: number
): {
	winner: 'release1' | 'release2' | 'tie';
	release1Score: ScoringResult;
	release2Score: ScoringResult;
	scoreDifference: number;
} {
	const score1 = scoreRelease(release1, profile, attrs1, size1Bytes);
	const score2 = scoreRelease(release2, profile, attrs2, size2Bytes);

	const diff = score1.totalScore - score2.totalScore;

	let winner: 'release1' | 'release2' | 'tie';
	if (diff > 0) {
		winner = 'release1';
	} else if (diff < 0) {
		winner = 'release2';
	} else {
		winner = 'tie';
	}

	return {
		winner,
		release1Score: score1,
		release2Score: score2,
		scoreDifference: Math.abs(diff)
	};
}

/**
 * Score multiple releases and sort by quality
 */
export function rankReleases(
	releases: Array<{ name: string; attributes?: ReleaseAttributes; sizeBytes?: number }>,
	profile: ScoringProfile
): Array<ScoringResult & { rank: number }> {
	const scored = releases.map((r) => scoreRelease(r.name, profile, r.attributes, r.sizeBytes));

	// Sort by score descending, banned/size-rejected/protocol-rejected releases go to the end
	scored.sort((a, b) => {
		const aRejected = a.isBanned || a.sizeRejected || a.protocolRejected;
		const bRejected = b.isBanned || b.sizeRejected || b.protocolRejected;
		if (aRejected && !bRejected) return 1;
		if (!aRejected && bRejected) return -1;
		return b.totalScore - a.totalScore;
	});

	return scored.map((s, i) => ({
		...s,
		rank: i + 1
	}));
}

/**
 * Filter releases that meet minimum quality threshold
 */
export function filterQualityReleases(
	releases: Array<{ name: string; attributes?: ReleaseAttributes; sizeBytes?: number }>,
	profile: ScoringProfile
): ScoringResult[] {
	return releases
		.map((r) => scoreRelease(r.name, profile, r.attributes, r.sizeBytes))
		.filter((r) => r.meetsMinimum && !r.isBanned && !r.sizeRejected && !r.protocolRejected);
}

const VIDEO_EXTENSION = /\.(mkv|mp4|m4v|avi|ts|m2ts|wmv|mov|webm|mpg|mpeg|strm)$/i;

/** The year or episode marker that ends the title in a library or release name. */
const END_OF_TITLE = /\b(?:19|20)\d{2}\b|\bS\d{1,2}E\d/i;

/** An IMDb id tag ("[imdbid-tt0120616]"), which the group parser takes for a group. */
const IMDB_ID = /^tt\d+$/i;

/**
 * Whether an existing file's name says which release it is.
 *
 * A file imported by Cinephage keeps its release title, but one found by a
 * library scan often carries a clean name like `The Mummy (1999).mkv`. Such a
 * name has no source and no release group, so every format score that hangs on
 * them (group tiers, WEB/BluRay, repacks...) scores zero for the existing file
 * while any real release scores them: a score comparison would then call
 * almost every release an upgrade.
 *
 * The parser also reads library names as if they were release titles, so what
 * it finds only counts when it cannot be part of the name itself: a source word
 * that belongs to the title (`Web of Lies (2009)`), and a "group" that is just
 * the last word of a name without any quality (`Show - S01E01`, `The Mummy`).
 */
export function isIdentifiableRelease(name: string): boolean {
	const baseName = fileBaseName(name);
	const attrs = parseRelease(baseName);

	const titleEnd = baseName.search(END_OF_TITLE);
	const sourceIsTitleWord =
		titleEnd > 0 && parseRelease(baseName.slice(0, titleEnd)).source === attrs.source;
	if (attrs.source !== 'unknown' && !sourceIsTitleWord) return true;

	const namesQuality =
		attrs.resolution !== 'unknown' || attrs.codec !== 'unknown' || attrs.audioCodec !== 'unknown';
	return namesQuality && Boolean(attrs.releaseGroup) && !IMDB_ID.test(attrs.releaseGroup ?? '');
}

function fileBaseName(name: string): string {
	return (name.split(/[\\/]/).pop() ?? name).replace(VIDEO_EXTENSION, '');
}

function parseFileName(name: string): ReleaseAttributes {
	return parseRelease(fileBaseName(name));
}

/** Bracketed tags that name the site a title was listed on, not the release. */
const SITE_TAG =
	/\[\s*(?:rartv|rarbg|eztvx?|ettv|ethd|tgx|(?:www\.)?[a-z0-9-]+\.(?:com|org|net|to|me|io|re|cc|mx|lol|ch|nz|co|info))\s*\]/gi;

/**
 * Whether two titles are the same release under different spellings: case,
 * separators and brackets, a file extension, and the tag of the site that
 * listed it. Every other word has to match, in order, so a different group,
 * quality, language or episode is never taken for the same release.
 */
export function isSameReleaseTitle(a: string, b: string): boolean {
	const words = (title: string) =>
		(VIDEO_EXTENSION.test(title) ? title.split(/[\\/]/).pop()! : title)
			.replace(VIDEO_EXTENSION, '')
			.replace(SITE_TAG, ' ')
			.toLowerCase()
			.split(/[\s._()[\]{}-]+/)
			.filter(Boolean)
			.join(' ');
	const normalized = words(a);
	return normalized !== '' && normalized === words(b);
}

/** The audio languages of an existing file, from its probe. */
interface ExistingAudio {
	languages: string[];
	/** False when the file may have languages that are not listed. */
	complete: boolean;
	/** Whether the file is known by a release title, not by the name of a library file. */
	isReleaseTitle: boolean;
}

function knowsLanguages(attrs: ReleaseAttributes, audio: ExistingAudio): boolean {
	const titleNamesLanguage = attrs.languages.some((token) => token !== 'multi' && token !== 'orig');
	return audio.complete || (audio.isReleaseTitle && titleNamesLanguage);
}

/**
 * The formats of an existing file when its probed languages count next to those
 * its name claims.
 *
 * Decided per format, and always in favour of the file: a language that is
 * wanted counts if the name or the probe has it, a penalty or a ban only if
 * both agree. A file that scored lower for its probe could be replaced by a
 * release that is no better but keeps silent about the language, again and
 * again.
 *
 * A file whose languages are unknown gets the benefit of the doubt: every
 * wanted language that it could have counts, and no penalty or ban. It may have
 * all of them, and a release without one must not take its place.
 */
function detectWithAudio(
	attrs: ReleaseAttributes,
	probed: string[],
	unknown: boolean,
	profile: ScoringProfile
): MatchedFormat[] {
	const languages = [
		...new Set([...attrs.languages, ...probed, ...(probed.length > 1 ? ['multi'] : [])])
	];
	const byName = matchFormats(attrs, getActiveFormats());
	const byProbe = matchFormats({ ...attrs, languages }, getActiveFormats());
	const nameIds = new Set(byName.map(({ format }) => format.id));
	const probeIds = new Set(byProbe.map(({ format }) => format.id));
	const score = ({ format }: Pick<MatchedFormat, 'format'>) => profile.formatScores[format.id] ?? 0;

	if (unknown) {
		return [
			...byName.filter((match) => !readsLanguages(match.format)),
			...getActiveFormats()
				.filter((format) => readsLanguages(format) && score({ format }) > 0)
				.filter((format) => matchesApartFromLanguage(format, attrs))
				.map((format) => ({ format, conditionResults: evaluateFormat(format, attrs).results }))
		];
	}

	return [
		...byName.filter(
			(match) => !readsLanguages(match.format) || score(match) >= 0 || probeIds.has(match.format.id)
		),
		...byProbe.filter((match) => !nameIds.has(match.format.id) && score(match) > 0)
	];
}

/** Whether a format would match if only its language conditions were fulfilled. */
function matchesApartFromLanguage(format: CustomFormat, attrs: ReleaseAttributes): boolean {
	const isLanguage = ({ type }: CustomFormat['conditions'][number]) => type === 'language';
	// One fulfilled condition is enough for those that are not required.
	const fulfilsOptional = format.conditions.some((c) => isLanguage(c) && !c.required);
	const conditions = format.conditions.filter(
		(c) => !isLanguage(c) && (c.required || !fulfilsOptional)
	);
	return evaluateFormat({ ...format, conditions }, attrs).matches;
}

/** The part of a score that comes from formats that read languages. */
function languageScore(result: ScoringResult): number {
	return result.matchedFormats
		.filter(({ format }) => readsLanguages(format))
		.reduce((sum, { score }) => sum + score, 0);
}

/** Languages that a file has, or counts as having, and the candidate lacks, as far as they are scored. */
function lostLanguages(existing: ScoringResult, candidate: ScoringResult): string[] {
	const candidateIds = new Set(candidate.matchedFormats.map(({ format }) => format.id));
	const languages = (formats: ScoredFormat[], negated: boolean) =>
		formats.flatMap(({ format }) =>
			format.conditions
				.filter((c) => c.type === 'language' && Boolean(c.negate) === negated)
				.flatMap((c) => c.language ?? [])
		);
	return [
		...new Set([
			...languages(
				existing.matchedFormats.filter(({ format }) => !candidateIds.has(format.id)),
				false
			),
			// A penalty for "not German" says that German is wanted, too.
			...languages(
				candidate.matchedFormats.filter(({ score }) => score < 0),
				true
			)
		])
	];
}

/**
 * Whether a candidate that is wanted for its audio language scores no lower
 * than the existing file for everything else.
 *
 * Formats that read languages are left out on both sides: points for the
 * language must not pay for a worse source. A lower resolution never counts as
 * equal, even for a profile that allows downgrades, and nothing is known to be
 * as good as a file of unknown resolution.
 */
function isAsGoodWithoutLanguages(
	existing: ScoringResult,
	candidate: ScoringResult,
	groupCredit: number
): boolean {
	const existingRank = RESOLUTION_ORDER[existing.resolution] ?? 0;
	const candidateRank = RESOLUTION_ORDER[candidate.resolution] ?? 0;
	if (existingRank === 0 || candidateRank < existingRank) return false;
	const score = (result: ScoringResult) => result.totalScore - languageScore(result);
	return score(candidate) - groupCredit >= score(existing);
}

/**
 * Check if a release is an upgrade over an existing one.
 *
 * When the existing file's name does not identify a release (see
 * {@link isIdentifiableRelease}), scores are not comparable, so only a strictly
 * higher resolution than the file's known resolution counts as an upgrade;
 * `existingUnidentified` is set on the result.
 *
 * When only the release group is missing, as in `Movie (2020) Bluray-1080p`,
 * the candidate gets no credit for its own group: the file may well come from
 * the same one, so that credit alone must not replace it.
 *
 * With `closesAudioGap` the candidate promises an audio language that the
 * existing file is proven to lack, and equals it in what no profile looks at
 * (`languages/equal-quality.ts`). Then it only must not score lower, see
 * {@link isAsGoodWithoutLanguages}; `minimumImprovement` does not apply.
 *
 * `existingAudio` is what the probe knows about the languages of the file, see
 * {@link detectWithAudio}. While the file may have other languages and its name
 * does not say, it counts as having every wanted one. If only that turns the
 * candidate down, `possiblyLost` is set to the wanted languages it lacks.
 *
 * `improvement` is always a finite number, also over a banned file.
 */
export function isUpgrade(
	existingRelease: string,
	candidateRelease: string,
	profile: ScoringProfile,
	options: {
		minimumImprovement?: number;
		allowSidegrade?: boolean;
		existingAttrs?: ReleaseAttributes;
		candidateAttrs?: ReleaseAttributes;
		existingSizeBytes?: number;
		candidateSizeBytes?: number;
		existingProtocol?: 'torrent' | 'usenet' | 'streaming';
		candidateProtocol?: 'torrent' | 'usenet' | 'streaming';
		existingAudio?: ExistingAudio;
		closesAudioGap?: boolean;
	} = {}
): {
	isUpgrade: boolean;
	improvement: number;
	existing: ScoringResult;
	candidate: ScoringResult;
	/** True when the existing name did not identify a release (resolution-only comparison). */
	existingUnidentified?: boolean;
	/** Set when the candidate lost only because the languages of the file are unknown. */
	possiblyLost?: string[];
	/**
	 * Set when an unidentified file is kept from a higher resolution because the
	 * candidate loses more points for languages than it gains for the resolution.
	 */
	lost?: string[];
	/** True when only the missing audio language makes the candidate an upgrade. */
	closesAudioGap?: boolean;
} {
	const { minimumImprovement = 0, allowSidegrade = false } = options;

	// The languages of an existing file can come from its probe instead of its
	// title. The very release it came from must not win on the claim that the
	// probe disproved, or it would be downloaded again.
	const existingAttrs =
		options.existingAttrs && isSameReleaseTitle(existingRelease, candidateRelease)
			? { ...options.existingAttrs, languages: parseRelease(existingRelease).languages }
			: options.existingAttrs;

	const nameAttrs = existingAttrs ?? parseRelease(existingRelease);
	const audio = options.existingAudio;
	const audioUnknown = audio !== undefined && !knowsLanguages(nameAttrs, audio);
	const existing = scoreRelease(
		existingRelease,
		profile,
		nameAttrs,
		options.existingSizeBytes,
		undefined,
		options.existingProtocol,
		audio && detectWithAudio(nameAttrs, audio.languages, audioUnknown, profile)
	);
	// A banned file scores -Infinity, which cannot be calculated with.
	const existingScore = existing.isBanned ? BANNED_SCORE : existing.totalScore;
	const candidate = scoreRelease(
		candidateRelease,
		profile,
		options.candidateAttrs,
		options.candidateSizeBytes,
		undefined,
		options.candidateProtocol
	);

	// Never upgrade to a banned, size-rejected, protocol-rejected, or below-minimum release
	if (
		candidate.isBanned ||
		candidate.sizeRejected ||
		candidate.protocolRejected ||
		!candidate.meetsMinimum
	) {
		return { isUpgrade: false, improvement: 0, existing, candidate };
	}

	// Check resolution downgrade prevention
	if (profile.preventDowngrades) {
		const candidateRes = candidate.resolution;
		const existingRes = existing.resolution;
		if (RESOLUTION_ORDER[candidateRes] < RESOLUTION_ORDER[existingRes]) {
			return {
				isUpgrade: false,
				improvement: candidate.totalScore - existingScore,
				existing,
				candidate
			};
		}
	}

	// Streaming placeholders (.strm) keep their own comparison rules.
	const existingIsStreaming =
		options.existingProtocol === 'streaming' || /\.strm$/i.test(existingRelease);

	// A library scan stores the group the parser read, so an IMDb id can arrive either way.
	const existingGroup =
		options.existingAttrs?.releaseGroup || parseFileName(existingRelease).releaseGroup;
	const existingGroupUnknown =
		!existingIsStreaming && (!existingGroup || IMDB_ID.test(existingGroup));
	const groupCredit = existingGroupUnknown
		? Math.max(0, candidate.breakdown.releaseGroupTier.score)
		: 0;
	const improvement = candidate.totalScore - existingScore - groupCredit;

	if (!existingIsStreaming && !isIdentifiableRelease(existingRelease)) {
		const existingRank = RESOLUTION_ORDER[existing.resolution] ?? 0;
		const candidateRank = RESOLUTION_ORDER[candidate.resolution] ?? 0;
		// An unknown existing resolution gives nothing to compare against:
		// grabbing on that would re-download the file on every search.
		const isHigher = existingRank > 0 && candidateRank > existingRank;
		// The languages are known apart from the name, so they can still be weighed.
		const languageLoss = audio ? languageScore(existing) - languageScore(candidate) : 0;
		const resolutionGain =
			candidate.breakdown.resolution.score - existing.breakdown.resolution.score;
		const isWorthIt = languageLoss <= 0 || resolutionGain > languageLoss;
		return {
			isUpgrade: isHigher && isWorthIt,
			improvement,
			existing,
			candidate,
			existingUnidentified: true,
			...(isHigher &&
				!isWorthIt && {
					[audioUnknown ? 'possiblyLost' : 'lost']: lostLanguages(existing, candidate)
				})
		};
	}

	const isEnough = (gain: number) =>
		allowSidegrade ? gain >= minimumImprovement : gain > minimumImprovement;
	const isUpgradeResult = isEnough(improvement);

	let possiblyLost: string[] | undefined;
	if (audioUnknown && !isUpgradeResult) {
		const byName = scoreRelease(existingRelease, profile, nameAttrs);
		const nameScore = byName.isBanned ? BANNED_SCORE : byName.totalScore;
		if (isEnough(candidate.totalScore - nameScore - groupCredit)) {
			possiblyLost = lostLanguages(existing, candidate);
		}
	}

	// The claim of a streaming release is never checked against its audio.
	if (
		!isUpgradeResult &&
		options.closesAudioGap &&
		!existingIsStreaming &&
		options.candidateProtocol !== 'streaming' &&
		improvement >= 0 &&
		isAsGoodWithoutLanguages(existing, candidate, groupCredit)
	) {
		return { isUpgrade: true, improvement, existing, candidate, closesAudioGap: true };
	}

	return {
		isUpgrade: isUpgradeResult,
		improvement,
		existing,
		candidate,
		...(possiblyLost && { possiblyLost })
	};
}

/**
 * Explain why a release scored the way it did
 */
export function explainScore(result: ScoringResult): string {
	const lines: string[] = [];

	lines.push(`Release: ${result.releaseName}`);
	lines.push(`Profile: ${result.profile}`);
	lines.push(`Total Score: ${result.totalScore}`);
	lines.push('');

	if (result.isBanned) {
		lines.push('BANNED');
		lines.push(`Reasons: ${result.bannedReasons.join(', ')}`);
		lines.push('');
	}

	if (result.sizeRejected) {
		lines.push('SIZE REJECTED');
		lines.push(`Reason: ${result.sizeRejectionReason}`);
		lines.push('');
	}

	if (result.protocolRejected) {
		lines.push('PROTOCOL REJECTED');
		lines.push(`Reason: ${result.protocolRejectionReason}`);
		lines.push('');
	}

	lines.push('Score Breakdown:');

	const categories = Object.entries(result.breakdown).filter(([, data]) => data.formats.length > 0);

	for (const [category, data] of categories) {
		const sign = data.score >= 0 ? '+' : '';
		lines.push(`  ${category}: ${sign}${data.score} (${data.formats.join(', ')})`);
	}

	lines.push('');
	lines.push(`Meets Minimum: ${result.meetsMinimum ? 'Yes' : 'No'}`);

	return lines.join('\n');
}

/**
 * Get all matched format IDs for a release
 */
export function getMatchedFormatIds(releaseName: string, attributes?: ReleaseAttributes): string[] {
	const attrs = attributes ?? parseRelease(releaseName);
	const matched = matchFormats(attrs, getActiveFormats());
	return matched.map((m) => m.format.id);
}

/**
 * Debug helper: show what formats matched and why
 */
export function debugRelease(
	releaseName: string,
	attributes?: ReleaseAttributes
): {
	releaseName: string;
	matchedFormats: Array<{
		id: string;
		name: string;
		category: string;
		conditions: Array<{
			type: string;
			matched: boolean;
			required: boolean;
			negate: boolean;
		}>;
	}>;
} {
	const attrs = attributes ?? parseRelease(releaseName);
	const matched = matchFormats(attrs, getActiveFormats());

	return {
		releaseName,
		matchedFormats: matched.map((m) => ({
			id: m.format.id,
			name: m.format.name,
			category: m.format.category,
			conditions: m.conditionResults.map((c) => ({
				type: c.condition.type,
				matched: c.matches,
				required: c.condition.required,
				negate: c.condition.negate
			}))
		}))
	};
}
