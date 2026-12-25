import type { DecisionStage, StageResult } from '../../types.js';
import type { GrabDecisionContext } from './types.js';
import { effectiveBuckets } from '#lib/server/quality/buckets.js';
import { isAboveResolution } from '#lib/types/library.js';

/**
 * Desired-resolution containment at grab approval.
 *
 * `movies.desired_qualities` is the user's explicit target list, chosen in the
 * add flow; `series.desired_resolution` is the same for a show, which keeps one
 * file per episode and so takes a single resolution. The scoring profile only *ranks* resolutions against each other
 * (Balanced scores 2160p 250 vs 1080p 200) - it never caps them - so a
 * movie added at 1080p grabbed the 2160p release whenever one existed: the
 * +50 point gap is worth more than the whole audio-language bonus (+25 max).
 * That is the reported defect: "1080p as desired quality" produced a 4K grab.
 *
 * Ranking is not a constraint, so this stage makes the declared list one. It
 * reuses `effectiveBuckets` (the same clamp the multi-quality paths apply):
 *
 *  - no declared list, or a profile range that empties it → no constraint
 *  - candidate resolution unknown                        → accepted (absence
 *    of evidence is never a rejection - same rule as LanguageStage)
 *  - any declared tier (multi-quality lists included)    → accepted
 *  - a known resolution outside the list                 → rejected, and the
 *    automatic search falls through to the next candidate
 *
 * `max_resolution` is the ceiling an admin put on the title or on the user who
 * asked for it. It holds whatever the declared list and the profile say. A title
 * that was in the library before it was asked for keeps its own settings; there
 * the ceiling of the open request holds for what that request covers.
 *
 * A forced/manual grab is the user's deliberate choice and bypasses it, like
 * the other policy stages.
 */
export class DesiredQualityStage implements DecisionStage<GrabDecisionContext> {
	name = 'desiredQuality';

	isEnabled(ctx: GrabDecisionContext): boolean {
		return !ctx.options.force;
	}

	async evaluate(ctx: GrabDecisionContext): Promise<StageResult> {
		const resolution = ctx.computed.scoringResult?.resolution;
		if (isAboveResolution(resolution, ctx.maxResolution)) {
			return {
				accepted: false,
				reason: `Resolution ${resolution} is above the title's ceiling of ${ctx.maxResolution}`,
				details: {
					rejectionType: 'desired_quality',
					resolution,
					maxResolution: ctx.maxResolution
				}
			};
		}

		if (isAboveResolution(resolution, ctx.requestMaxResolution)) {
			return {
				accepted: false,
				reason: `Resolution ${resolution} is above the ceiling of ${ctx.requestMaxResolution} of an open request`,
				details: {
					rejectionType: 'desired_quality',
					resolution,
					maxResolution: ctx.requestMaxResolution
				}
			};
		}

		const desired = effectiveBuckets(
			ctx.desiredQualities,
			ctx.profile.minResolution,
			ctx.profile.maxResolution
		);
		if (desired.length === 0) return { accepted: true };

		if (!resolution || resolution === 'unknown') return { accepted: true };
		if (desired.includes(resolution)) return { accepted: true };

		return {
			accepted: false,
			reason: `Resolution ${resolution} is outside the desired qualities [${desired.join(', ')}]`,
			details: { rejectionType: 'desired_quality', resolution, desiredQualities: desired }
		};
	}
}
