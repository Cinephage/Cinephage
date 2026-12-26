/**
 * UpgradeableSpecification
 *
 * Determines if a new release qualifies as an upgrade over an existing file.
 * Uses the existing scoring engine to compare releases.
 *
 * Checks:
 * 1. Profile allows upgrades
 * 2. Score improvement meets minimum increment
 * 3. New score doesn't exceed upgradeUntilScore cutoff
 */

import { compareWithLibraryFile } from '#lib/server/library/compare-library-file.js';
import { qualityFilter } from '#lib/server/quality/index.js';
import type {
	IMonitoringSpecification,
	MovieContext,
	EpisodeContext,
	SpecificationResult,
	ReleaseCandidate
} from './types.js';
import { reject, accept, RejectionReason } from './types.js';
import type { ScoringProfile } from '#lib/server/scoring/types.js';
import { closesAudioGap } from '#lib/server/languages/language-shortfall.js';

/**
 * Check if a release is an upgrade for a movie
 */
export class MovieUpgradeableSpecification implements IMonitoringSpecification<MovieContext> {
	async isSatisfied(
		context: MovieContext,
		release?: ReleaseCandidate
	): Promise<SpecificationResult> {
		// Must have existing file to upgrade
		if (!context.existingFile) {
			return reject('no_existing_file');
		}

		// Must have release candidate
		if (!release) {
			return reject('no_release_candidate');
		}

		// Must have profile
		if (!context.profile) {
			return reject(RejectionReason.NO_PROFILE);
		}

		// Check if upgrades are allowed
		if (!context.profile.upgradesAllowed) {
			return reject(RejectionReason.UPGRADES_NOT_ALLOWED);
		}

		// Get the full profile with format scores
		const fullProfile = await qualityFilter.getProfile(context.profile.id);
		if (!fullProfile) {
			return reject(RejectionReason.NO_PROFILE);
		}

		// Determine protocols for scoring comparison
		const existingProtocol: 'streaming' | undefined = context.existingFile.relativePath.endsWith(
			'.strm'
		)
			? 'streaming'
			: undefined;
		const candidateProtocol = release.protocol;

		// Prevent infinite upgrade loop: .strm files already represent the best
		// streaming quality available via the Cinephage Library. Reject upgrades
		// from .strm to another streaming release (same content source).
		const existingIsStrm = context.existingFile.relativePath.endsWith('.strm');
		if (existingIsStrm && release.protocol === 'streaming') {
			return reject(RejectionReason.QUALITY_NOT_BETTER);
		}

		// Streamer profile: any non-.strm file is automatically replaced by streaming.
		// The streaming format is the target - no score comparison needed.
		if (!existingIsStrm && release.protocol === 'streaming' && context.profile.id === 'streamer') {
			return accept();
		}

		// Compare using scorer
		const comparison = await compareWithLibraryFile(
			'movie',
			context.existingFile,
			release.title,
			fullProfile as ScoringProfile,
			{
				minimumImprovement: context.profile.minScoreIncrement || 0,
				allowSidegrade: false,
				candidateSizeBytes: release.size,
				existingProtocol,
				candidateProtocol,
				closesAudioGap: closesAudioGap(context.existingFile.audioGap, release)
			}
		);

		if (!comparison.isUpgrade) {
			if (comparison.languageReason) {
				return reject(comparison.languageReason);
			}
			if (comparison.existingUnidentified) {
				return reject(RejectionReason.EXISTING_FILE_UNIDENTIFIED);
			}
			// Determine specific reason
			if (context.profile.preventDowngrades) {
				// Check if score improved but resolution downgraded
				if (comparison.improvement > 0) {
					return reject(RejectionReason.RESOLUTION_DOWNGRADE);
				}
			}
			if (comparison.improvement <= 0) {
				return reject(RejectionReason.QUALITY_NOT_BETTER);
			} else if (comparison.improvement < (context.profile.minScoreIncrement || 0)) {
				return reject(RejectionReason.IMPROVEMENT_TOO_SMALL);
			}
			return reject(RejectionReason.QUALITY_NOT_BETTER);
		}

		return accept();
	}
}

/**
 * Check if a release is an upgrade for an episode
 */
export class EpisodeUpgradeableSpecification implements IMonitoringSpecification<EpisodeContext> {
	async isSatisfied(
		context: EpisodeContext,
		release?: ReleaseCandidate
	): Promise<SpecificationResult> {
		// Must have existing file to upgrade
		if (!context.existingFile) {
			return reject('no_existing_file');
		}

		// Must have release candidate
		if (!release) {
			return reject('no_release_candidate');
		}

		// Must have profile
		if (!context.profile) {
			return reject(RejectionReason.NO_PROFILE);
		}

		// Check if upgrades are allowed
		if (!context.profile.upgradesAllowed) {
			return reject(RejectionReason.UPGRADES_NOT_ALLOWED);
		}

		// Get the full profile with format scores
		const fullProfile = await qualityFilter.getProfile(context.profile.id);
		if (!fullProfile) {
			return reject(RejectionReason.NO_PROFILE);
		}

		// Determine protocols for scoring comparison
		const existingProtocol: 'streaming' | undefined = context.existingFile.relativePath.endsWith(
			'.strm'
		)
			? 'streaming'
			: undefined;
		const candidateProtocol = release.protocol;

		// Prevent infinite upgrade loop: .strm files already represent the best
		// streaming quality available via the Cinephage Library. Reject upgrades
		// from .strm to another streaming release (same content source).
		const existingIsStrmE = context.existingFile.relativePath.endsWith('.strm');
		if (existingIsStrmE && release.protocol === 'streaming') {
			return reject(RejectionReason.QUALITY_NOT_BETTER);
		}

		// Streamer profile: any non-.strm file is automatically replaced by streaming.
		// The streaming format is the target - no score comparison needed.
		if (!existingIsStrmE && release.protocol === 'streaming' && context.profile.id === 'streamer') {
			return accept();
		}

		// Compare using scorer
		const comparisonE = await compareWithLibraryFile(
			'episode',
			context.existingFile,
			release.title,
			fullProfile as ScoringProfile,
			{
				minimumImprovement: context.profile.minScoreIncrement || 0,
				allowSidegrade: false,
				candidateSizeBytes: release.size,
				existingProtocol,
				candidateProtocol,
				closesAudioGap: closesAudioGap(context.existingFile.audioGap, release)
			}
		);

		if (!comparisonE.isUpgrade) {
			if (comparisonE.languageReason) {
				return reject(comparisonE.languageReason);
			}
			if (comparisonE.existingUnidentified) {
				return reject(RejectionReason.EXISTING_FILE_UNIDENTIFIED);
			}
			// Determine specific reason
			if (context.profile.preventDowngrades) {
				// Check if score improved but resolution downgraded
				if (comparisonE.improvement > 0) {
					return reject(RejectionReason.RESOLUTION_DOWNGRADE);
				}
			}
			if (comparisonE.improvement <= 0) {
				return reject(RejectionReason.QUALITY_NOT_BETTER);
			} else if (comparisonE.improvement < (context.profile.minScoreIncrement || 0)) {
				return reject(RejectionReason.IMPROVEMENT_TOO_SMALL);
			}
			return reject(RejectionReason.QUALITY_NOT_BETTER);
		}

		return accept();
	}
}

/**
 * Convenience function to check if a release is an upgrade for a movie
 */
export async function isMovieUpgrade(
	context: MovieContext,
	release: ReleaseCandidate
): Promise<boolean> {
	const spec = new MovieUpgradeableSpecification();
	const result = await spec.isSatisfied(context, release);
	return result.accepted;
}

/**
 * Convenience function to check if a release is an upgrade for an episode
 */
export async function isEpisodeUpgrade(
	context: EpisodeContext,
	release: ReleaseCandidate
): Promise<boolean> {
	const spec = new EpisodeUpgradeableSpecification();
	const result = await spec.isSatisfied(context, release);
	return result.accepted;
}
