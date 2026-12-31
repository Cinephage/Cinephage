import type { DecisionStage, StageResult } from '../../types.js';
import type { GrabDecisionContext, ExistingFile, UpgradeStatus } from './types.js';
import {
	compareWithEpisodeFiles,
	compareWithLibraryFile
} from '#lib/server/library/compare-library-file.js';
import { closesAudioGap, languagesTakenFor } from '#lib/server/languages/language-shortfall.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	effectiveBuckets,
	isMultiQualityMode,
	selectBestExistingFileInBucket
} from '#lib/server/quality/buckets.js';

const logger = createChildLogger({ module: 'UpgradeStage' });

/** The release has the missing language, but this grab may not be made for it. */
function describeIgnoredGap(files: ExistingFile[]): string {
	const why = files.find((file) => file.audioGapIgnored)?.audioGapIgnored;
	return why ? `; not taken for the missing audio language: ${why}` : '';
}

function languagesToProve(files: ExistingFile[], releaseTitle: string): string[] {
	return [...new Set(files.flatMap((file) => languagesTakenFor(file.audioGap, releaseTitle)))];
}

export class UpgradeStage implements DecisionStage<GrabDecisionContext> {
	name = 'upgrade';

	isEnabled(_ctx: GrabDecisionContext): boolean {
		return true;
	}

	async evaluate(ctx: GrabDecisionContext): Promise<StageResult> {
		const { existingFiles, profile, options, target, desiredQualities } = ctx;

		if (existingFiles.length === 0) {
			ctx.computed.upgradeStatus = 'new';
			return { accepted: true, details: { upgradeStatus: 'new' } };
		}

		if (options.force) {
			ctx.computed.upgradeStatus = 'upgrade';
			return { accepted: true, details: { upgradeStatus: 'upgrade' } };
		}

		if (!profile.upgradesAllowed) {
			ctx.computed.upgradeStatus = 'blocked';
			return {
				accepted: false,
				reason: 'Upgrades are disabled for this profile',
				details: { rejectionType: 'upgrades_disabled', upgradeStatus: 'blocked' }
			};
		}

		// Multi-quality: scope the movie comparison to the candidate's resolution
		// bucket. An empty bucket is treated as a fresh fill (upgradeStatus 'new').
		if (target.type === 'movie') {
			const candidateResolution = ctx.computed.scoringResult?.resolution;
			const effective = effectiveBuckets(
				desiredQualities,
				profile.minResolution,
				profile.maxResolution
			);
			if (
				candidateResolution &&
				isMultiQualityMode(effective) &&
				effective.includes(candidateResolution)
			) {
				const inBucket = selectBestExistingFileInBucket(existingFiles, candidateResolution);
				if (!inBucket) {
					ctx.computed.upgradeStatus = 'new';
					return { accepted: true, details: { upgradeStatus: 'new' } };
				}
				return this.evaluateSingleFile(
					ctx,
					inBucket,
					existingFiles.filter((file) => file.quality?.resolution === candidateResolution)
				);
			}
		}

		const result =
			target.type === 'movie' || target.type === 'episode'
				? await this.evaluateSingleFile(ctx, existingFiles[0], existingFiles)
				: await this.evaluateMultiFile(ctx);
		return result.accepted ? this.evaluateOneRelease(ctx, result) : result;
	}

	/**
	 * A file of several episodes is imported for all of them or not at all, so an
	 * episode that would lose by it turns the release down: it would be downloaded
	 * for nothing.
	 */
	private async evaluateOneRelease(
		ctx: GrabDecisionContext,
		accepted: StageResult
	): Promise<StageResult> {
		const { release, profile, filesOfOneRelease = [] } = ctx;
		for (const files of filesOfOneRelease) {
			const { outcome } = await compareWithEpisodeFiles(files, release, profile, {
				episodeCount: filesOfOneRelease.length
			});
			if (outcome !== 'downgraded') continue;
			ctx.computed.upgradeStatus = 'rejected';
			return {
				accepted: false,
				reason: 'Not an upgrade: it also has an episode for which the library is better',
				details: { rejectionType: 'not_upgrade', upgradeStatus: 'rejected' }
			};
		}
		return accepted;
	}

	/** @param replaced - every file the import would replace, `existing` included */
	private async evaluateSingleFile(
		ctx: GrabDecisionContext,
		existing: ExistingFile,
		replaced: ExistingFile[]
	): Promise<StageResult> {
		const { release, profile, options } = ctx;

		const isStreamingExisting = existing.relativePath.endsWith('.strm');
		const isStreamingCandidate = release.protocol === 'streaming';

		if (isStreamingExisting && isStreamingCandidate) {
			ctx.computed.upgradeStatus = 'rejected';
			return {
				accepted: false,
				reason: 'Cannot upgrade streaming with streaming',
				details: { rejectionType: 'not_upgrade', upgradeStatus: 'rejected' }
			};
		}

		if (!isStreamingExisting && isStreamingCandidate && profile.id === 'streamer') {
			ctx.computed.upgradeStatus = 'upgrade';
			return { accepted: true, details: { upgradeStatus: 'upgrade' } };
		}

		const kind = ctx.target.type === 'movie' ? 'movie' : 'episode';
		const compare = (file: ExistingFile, closesAudioGap: boolean) =>
			compareWithLibraryFile(kind, file, release.title, profile, {
				minimumImprovement: profile.minScoreIncrement,
				allowSidegrade: options.allowSidegrade,
				candidateSizeBytes: release.size,
				existingSizeBytes: file.size ?? undefined,
				candidateProtocol: release.protocol,
				closesAudioGap
			});

		const closesGap = replaced.every((file) => closesAudioGap(file.audioGap, release));
		let result =
			kind === 'episode'
				? await compareWithEpisodeFiles(replaced, release, profile, {
						episodeCount: 1,
						allowSidegrade: options.allowSidegrade
					})
				: await compare(existing, closesGap);
		if (kind === 'movie' && result.closesAudioGap) {
			// A swap for the language must not cost a better file next to this one.
			for (const file of replaced) {
				if ((await compare(file, true)).isUpgrade) continue;
				result = await compare(existing, false);
				break;
			}
		}

		ctx.computed.existingScore = result.existing.totalScore;

		let upgradeStatus: UpgradeStatus;
		if (result.isUpgrade) {
			upgradeStatus = result.improvement === 0 && !result.closesAudioGap ? 'sidegrade' : 'upgrade';
		} else {
			upgradeStatus = result.improvement < 0 ? 'downgrade' : 'rejected';
		}
		ctx.computed.upgradeStatus = upgradeStatus;

		if (!result.isUpgrade) {
			return {
				accepted: false,
				reason:
					(result.keptReason ??
						`Not an upgrade (candidate: ${result.candidate.totalScore}, existing: ${result.existing.totalScore}, improvement: ${result.improvement})`) +
					describeIgnoredGap(replaced),
				details: { rejectionType: 'not_upgrade', upgradeStatus }
			};
		}

		if (result.closesAudioGap) {
			ctx.computed.takenForLanguages = languagesToProve(replaced, release.title);
			logger.info(
				{
					title: release.title,
					existing: existing.sceneName ?? existing.relativePath,
					missing: existing.audioGap?.missing
				},
				'[UpgradeStage] No better score, but the existing file lacks a wanted audio language'
			);
		}

		return { accepted: true, details: { upgradeStatus } };
	}

	private async evaluateMultiFile(ctx: GrabDecisionContext): Promise<StageResult> {
		const { release, existingFiles, profile, options, target } = ctx;

		const targetEpisodeIds =
			target.type === 'season' || target.type === 'series' ? target.episodeIds : [];
		const episodeIdSet = new Set(targetEpisodeIds);

		const filesByEpisode = new Map<string, ExistingFile[]>();
		for (const f of existingFiles) {
			for (const eid of f.episodeIds ?? []) {
				if (episodeIdSet.has(eid) && f.relativePath) {
					filesByEpisode.set(eid, [...(filesByEpisode.get(eid) ?? []), f]);
				}
			}
		}

		// A swap for the language takes the place of every file at once, so it only
		// counts if each of them lacks the language and none of them is better.
		let onlyForLanguage = 0;
		let everyFileGains = true;

		let improved = 0;
		let unchanged = 0;
		let downgraded = 0;
		let newEpisodes = 0;
		let unknownLanguages = 0;

		for (const episodeId of episodeIdSet) {
			const files = filesByEpisode.get(episodeId);
			if (!files) {
				newEpisodes++;
				continue;
			}
			if (ctx.keptEpisodeIds?.has(episodeId)) {
				unchanged++;
				continue;
			}

			const result = await compareWithEpisodeFiles(files, release, profile, {
				episodeCount: episodeIdSet.size,
				allowSidegrade: options.allowSidegrade
			});
			everyFileGains &&=
				result.isUpgrade &&
				files.every((file) => closesAudioGap(file.audioGap, release, episodeIdSet.size));

			if (result.possiblyLost) unknownLanguages++;
			if (result.closesAudioGap) {
				onlyForLanguage++;
			} else if (result.outcome === 'improved') {
				improved++;
			} else if (result.outcome === 'downgraded') {
				downgraded++;
			} else {
				unchanged++;
			}
		}

		const total = improved + onlyForLanguage + unchanged + downgraded + newEpisodes;
		const isMajority = (count: number) => count > total / 2;
		const neededForLanguage = !isMajority(improved + newEpisodes);
		if (everyFileGains) improved += onlyForLanguage;
		else unchanged += onlyForLanguage;

		const benefitCount = improved + newEpisodes;
		const isMajorityBenefit = isMajority(benefitCount);
		if (isMajorityBenefit && neededForLanguage) {
			ctx.computed.takenForLanguages = languagesToProve(
				[...filesByEpisode.values()].flat(),
				release.title
			);
		}

		const upgradeStatus: UpgradeStatus = isMajorityBenefit ? 'upgrade' : 'rejected';
		ctx.computed.upgradeStatus = upgradeStatus;

		if (!isMajorityBenefit) {
			return {
				accepted: false,
				reason:
					`Not enough episodes benefit (${benefitCount}/${total} improved)` +
					(unknownLanguages > 0
						? `; ${unknownLanguages} kept: languages of the file unknown`
						: '') +
					describeIgnoredGap(existingFiles),
				details: {
					rejectionType: 'not_upgrade',
					upgradeStatus,
					upgradeStats: { improved, unchanged, downgraded, newEpisodes }
				}
			};
		}

		return {
			accepted: true,
			details: {
				upgradeStatus,
				upgradeStats: { improved, unchanged, downgraded, newEpisodes }
			}
		};
	}
}
