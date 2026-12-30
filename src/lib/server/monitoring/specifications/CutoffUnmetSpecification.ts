/**
 * CutoffUnmetSpecification
 *
 * Checks if an existing file scores below the profile's upgradeUntilScore. A file
 * that has reached it is good enough, and the scheduled cutoff search leaves it
 * alone. A profile without one (0 or less) never stops looking.
 *
 * Only the cutoff search asks this. The upgrade task and searches started by the
 * user look for a better release whatever the file scores.
 */

import { qualityFilter } from '#lib/server/quality/index.js';
import { scoreRelease } from '#lib/server/scoring/scorer.js';
import { buildExistingAttrs, type ExistingFileRecord } from '#lib/server/scoring/utils.js';
import type {
	IMonitoringSpecification,
	MovieContext,
	EpisodeContext,
	SpecificationResult,
	ReleaseCandidate
} from './types.js';
import { reject, accept, RejectionReason } from './types.js';

async function isAtCutoff(
	file: ExistingFileRecord,
	profile: { id: string; upgradeUntilScore: number | null },
	mediaType: 'movie' | 'tv'
): Promise<boolean> {
	const cutoff = profile.upgradeUntilScore ?? -1;
	if (cutoff <= 0) return false;

	// The context may hold the bare row; the scores of a built-in profile are in code.
	const fullProfile = await qualityFilter.getProfile(profile.id);
	if (!fullProfile) return false;

	const { totalScore } = scoreRelease(
		file.sceneName || file.relativePath,
		fullProfile,
		buildExistingAttrs(file),
		undefined,
		{ mediaType }
	);
	return totalScore >= cutoff;
}

/**
 * Check if a movie's existing file is still below the cutoff of its profile
 */
export class MovieCutoffUnmetSpecification implements IMonitoringSpecification<MovieContext> {
	async isSatisfied(
		context: MovieContext,
		_release?: ReleaseCandidate
	): Promise<SpecificationResult> {
		// Must have existing file to evaluate (otherwise it's missing, not upgrade)
		if (!context.existingFile) {
			return reject('no_existing_file');
		}

		// Must have profile
		if (!context.profile) {
			return reject(RejectionReason.NO_PROFILE);
		}

		// Check if upgrades are allowed by the profile
		if (!context.profile.upgradesAllowed) {
			return reject(RejectionReason.UPGRADES_NOT_ALLOWED);
		}

		if (await isAtCutoff(context.existingFile, context.profile, 'movie')) {
			return reject(RejectionReason.ALREADY_AT_CUTOFF);
		}

		return accept();
	}
}

/**
 * Check if an episode's existing file is still below the cutoff of its profile
 */
export class EpisodeCutoffUnmetSpecification implements IMonitoringSpecification<EpisodeContext> {
	async isSatisfied(
		context: EpisodeContext,
		_release?: ReleaseCandidate
	): Promise<SpecificationResult> {
		// Must have existing file to evaluate (otherwise it's missing, not upgrade)
		if (!context.existingFile) {
			return reject('no_existing_file');
		}

		// Must have profile
		if (!context.profile) {
			return reject(RejectionReason.NO_PROFILE);
		}

		// Check if upgrades are allowed by the profile
		if (!context.profile.upgradesAllowed) {
			return reject(RejectionReason.UPGRADES_NOT_ALLOWED);
		}

		if (await isAtCutoff(context.existingFile, context.profile, 'tv')) {
			return reject(RejectionReason.ALREADY_AT_CUTOFF);
		}

		return accept();
	}
}

/**
 * Convenience function to check if a movie is eligible for upgrade searching
 */
export async function isMovieCutoffUnmet(context: MovieContext): Promise<boolean> {
	const spec = new MovieCutoffUnmetSpecification();
	const result = await spec.isSatisfied(context);
	return result.accepted;
}

/**
 * Convenience function to check if an episode is eligible for upgrade searching
 */
export async function isEpisodeCutoffUnmet(context: EpisodeContext): Promise<boolean> {
	const spec = new EpisodeCutoffUnmetSpecification();
	const result = await spec.isSatisfied(context);
	return result.accepted;
}
