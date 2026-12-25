/**
 * Subtitle Acquisition - candidate selection
 *
 * Single implementation of "given search results and one requirement, which
 * result may we download?". Every acquisition path (import, missing task,
 * upgrades, single/batch auto-search) routes through here so candidate
 * filtering cannot drift:
 *
 * 1. the full requirement tuple (language + variant + accessibility) must match
 *    via the shared matcher - a regular subtitle never fills a forced
 *    requirement and vice versa;
 * 2. only then is the 0-100 `matchScore` compared against the threshold.
 *
 * Hash matches are NOT exempt: `matchesRequirement` takes no hash input by
 * design, so a hash-verified result must still satisfy the tuple.
 *
 * When nothing is accepted, `bestRejected` carries the highest-scoring rejected
 * candidate plus why it lost, so callers can report "N results, best score X
 * below threshold Y" instead of a misleading "no results".
 */

import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import { DEFAULT_MINIMUM_SCORE } from '#lib/shared/language-profile.js';
import { createChildLogger } from '#lib/logging/index.js';
import { extractEpisode } from '#lib/server/indexers/parser/patterns/episode.js';
import { matchesRequirement, type SubtitleLike } from './requirement-matcher.js';
import { DEFAULT_DOWNLOAD_ATTEMPTS } from './download-attempts.js';

/** Minimal search-result shape needed for candidate selection. */
export interface SearchResultLike extends SubtitleLike {
	language: string;
	matchScore: number;
}

/** Why the best candidate was rejected. */
export type CandidateRejectionReason = 'requirement' | 'threshold';

export interface CandidateSelection<T extends SearchResultLike> {
	/** Highest-scoring candidate that satisfies the tuple and the threshold. */
	best?: T;
	/**
	 * Highest-scoring result that was rejected, present only when `best` is
	 * absent and at least one result was rejected. `reason` is 'requirement'
	 * when that result failed the requirement tuple, 'threshold' when it matched
	 * the tuple but scored below `minScore`.
	 */
	bestRejected?: { result: T; reason: CandidateRejectionReason };
}

/**
 * Accepted candidates for a requirement, sorted by match score descending.
 * A result is accepted when the matcher passes AND `matchScore >= minScore`.
 */
export function selectCandidates<T extends SearchResultLike>(
	results: readonly T[],
	requirement: SubtitleRequirement,
	minScore: number = DEFAULT_MINIMUM_SCORE
): T[] {
	return results
		.filter(
			(result) =>
				matchesRequirement(
					{
						language: result.language,
						isForced: result.isForced,
						isHearingImpaired: result.isHearingImpaired
					},
					requirement
				) && result.matchScore >= minScore
		)
		.sort((a, b) => b.matchScore - a.matchScore);
}

/**
 * Pick the best downloadable candidate for a single requirement.
 *
 * @param results - Provider search results (any language/variant).
 * @param requirement - The requirement tuple the candidate must satisfy.
 * @param minScore - Minimum match score on the normalized 0-100 scale.
 * @returns `best` when a candidate is acceptable, otherwise (optionally)
 *          `bestRejected` describing the strongest rejected result.
 */
export function selectBestCandidate<T extends SearchResultLike>(
	results: readonly T[],
	requirement: SubtitleRequirement,
	minScore: number = DEFAULT_MINIMUM_SCORE
): CandidateSelection<T> {
	let best: T | undefined;
	let bestRejected: { result: T; reason: CandidateRejectionReason } | undefined;

	for (const result of results) {
		const tupleMatches = matchesRequirement(
			{
				language: result.language,
				isForced: result.isForced,
				isHearingImpaired: result.isHearingImpaired
			},
			requirement
		);

		if (tupleMatches && result.matchScore >= minScore) {
			if (!best || result.matchScore > best.matchScore) {
				best = result;
			}
			continue;
		}

		const reason: CandidateRejectionReason = tupleMatches ? 'threshold' : 'requirement';
		if (!bestRejected || result.matchScore > bestRejected.result.matchScore) {
			bestRejected = { result, reason };
		}
	}

	// When an acceptable candidate exists the rejection detail is irrelevant.
	return best ? { best } : bestRejected ? { bestRejected } : {};
}

/**
 * A candidate that is known not to fit before anything is asked of its provider:
 * it costs nothing, so it uses up no download attempt and is not an error.
 */
export class CandidateRefusedError extends Error {
	override readonly name = 'CandidateRefusedError';
}

/** A candidate whose download failed, with the reason. */
export interface FailedDownload<T> {
	candidate: T;
	error: string;
	/** Refused without a download (see `CandidateRefusedError`). */
	refused?: true;
}

/** Thrown when every attempted candidate failed; `failures` lists them in order. */
export class CandidateDownloadError<T> extends Error {
	/** Nothing was downloaded: no candidate fits, which is not a failure. */
	readonly allRefused: boolean;

	constructor(readonly failures: FailedDownload<T>[]) {
		const first = failures.find((failure) => !failure.refused) ?? failures[0];
		super(
			failures.length > 1
				? `${first.error} (and ${failures.length - 1} more candidate${failures.length > 2 ? 's' : ''} failed)`
				: (first?.error ?? 'No candidate to download')
		);
		this.name = 'CandidateDownloadError';
		this.allRefused = failures.length > 0 && failures.every((failure) => failure.refused);
	}
}

/**
 * Download the first candidate that works, in the given (best-first) order.
 *
 * A failed download falls through to the next candidate, up to
 * `maxAttempts` downloads, so a season pack refused for lacking the episode no longer
 * leaves the episode without a subtitle when another result would do. The
 * callers resolve `maxAttempts` from the language settings; this module only
 * enforces the bound.
 *
 * @returns the candidate that was downloaded, its result, and the candidates
 *          that failed before it.
 * @throws CandidateDownloadError when no attempted candidate could be downloaded.
 */
export async function downloadFirstAvailable<T, R>(
	candidates: readonly T[],
	download: (candidate: T) => Promise<R>,
	maxAttempts: number = DEFAULT_DOWNLOAD_ATTEMPTS
): Promise<{ candidate: T; result: R; failures: FailedDownload<T>[] }> {
	const failures: FailedDownload<T>[] = [];
	let attempts = 0;
	for (const candidate of candidates) {
		if (attempts >= Math.max(1, maxAttempts)) break;
		try {
			return { candidate, result: await download(candidate), failures };
		} catch (error) {
			const refused = error instanceof CandidateRefusedError;
			if (!refused) attempts++;
			failures.push({
				candidate,
				error: error instanceof Error ? error.message : String(error),
				...(refused ? { refused } : {})
			});
		}
	}
	throw new CandidateDownloadError(failures);
}

const fallbackLogger = createChildLogger({ logDomain: 'subtitles' as const });

/** Log the candidates that failed before the one that was downloaded. */
export function logFallback(
	context: Record<string, unknown>,
	failures: readonly FailedDownload<SearchResultLike & { providerName?: string }>[]
): void {
	if (failures.length === 0) return;
	fallbackLogger.info(
		{
			...context,
			failed: failures.map(({ candidate, error }) => ({
				provider: candidate.providerName,
				score: candidate.matchScore,
				error
			}))
		},
		'Downloaded a lower-ranked subtitle candidate after the better ones failed'
	);
}

/** The episode a subtitle is wanted for, as the episode file holds it. */
export interface EpisodeTarget {
	season: number;
	/** Every episode number the video file covers in that season */
	episodeNumbers: readonly number[];
	/** Absolute number, when known (anime releases count episodes across seasons) */
	absoluteEpisode?: number | null;
}

/**
 * The other episode a release name states, or null when it names this one,
 * a pack that holds it, or nothing at all. Providers search by episode but a
 * result can still be another episode's subtitle (a site listing every
 * episode of a series under one title): a name that says so is not
 * downloaded. A different season number is not judged, since anime
 * releases often number seasons differently from the library.
 */
export function releaseNamesOtherEpisode(
	releaseName: string | null | undefined,
	target: EpisodeTarget
): string | null {
	if (!releaseName) return null;
	const info = extractEpisode(releaseName)?.info;
	if (!info) return null;

	if (info.episodes?.length) {
		if (info.season !== undefined && info.season !== target.season) return null;
		if (info.episodes.some((e) => target.episodeNumbers.includes(e))) return null;
		const season = info.season ?? target.season;
		return `S${String(season).padStart(2, '0')}E${info.episodes.map((e) => String(e).padStart(2, '0')).join('-E')}`;
	}

	if (info.absoluteEpisode !== undefined && info.season === undefined) {
		const absolute = info.absoluteEpisode;
		if (absolute === target.absoluteEpisode || target.episodeNumbers.includes(absolute)) {
			return null;
		}
		return `episode ${absolute}`;
	}

	return null;
}
