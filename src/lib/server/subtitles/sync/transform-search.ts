/**
 * Constant-transform search: framerate ratio + offset, with a confidence guard.
 *
 * A subtitle timed for another release of the same media is usually off by
 * either a constant offset, or a framerate change (PAL speed-up 23.976 ↔ 25,
 * 24 ↔ 23.976...) plus an offset. A framerate mismatch makes the error grow
 * over the runtime (~4 % for 25 ↔ 23.976: ~25 s after 10 minutes), which no
 * constant offset can fix. Like alass, we try a fixed set of ratios, align each
 * one with the constant-offset aligner, and keep the best.
 *
 * Every candidate is then compared with leaving the subtitle untouched: if it
 * does not clearly beat that baseline, the subtitle is kept as is. This stops
 * an automatic sync from shifting an already correct subtitle onto a spurious
 * peak (noisy VAD, music-heavy audio).
 */

import type { ScoreFunction, TimeDelta, TimeSpan } from './types.js';
import { scaleSpan } from './types.js';
import { prepareTimeSpans } from './prepare.js';
import { alignNosplit, computeScoreAtOffset } from './align-nosplit.js';

/** NTSC film rate: 24000/1001 ≈ 23.976 fps. */
const FILM_FPS = 24000 / 1001;

/**
 * Factors applied to the subtitle's timestamps. Identity comes first; each
 * other entry corrects a subtitle timed at one common rate for media at another.
 */
export const FRAMERATE_RATIOS: readonly number[] = [
	1,
	25 / FILM_FPS,
	FILM_FPS / 25,
	25 / 24,
	24 / 25,
	24 / FILM_FPS,
	FILM_FPS / 24
];

/**
 * Relative score gain a framerate change must bring over the best plain
 * offset before it is used. Keeps a noise-level difference from rescaling a
 * subtitle that only needed shifting.
 */
export const RATIO_MIN_GAIN = 0.05;

/**
 * Relative score gain the chosen transform must bring over leaving the
 * subtitle untouched before it is applied.
 */
export const BASELINE_MIN_GAIN = 0.05;

/**
 * With `maxAbsOffset`, a best offset this close (ms) to either edge of the
 * search window is a truncated peak: the true alignment lies beyond the cap,
 * and the edge value is not an alignment at all, so it is never applied.
 */
export const WINDOW_EDGE_MARGIN_MS = 1_000;

/** A timestamp transform: t' = round(t · ratio) + delta. */
export interface TimeTransform {
	ratio: number;
	delta: TimeDelta;
}

export interface TransformSearchResult extends TimeTransform {
	/** Score of the chosen transform (equals baselineScore when not applied) */
	score: number;
	/** Score of the subtitle as it is (ratio 1, offset 0) */
	baselineScore: number;
	/** False when no candidate beat the baseline: the subtitle stays as it is */
	applied: boolean;
}

export interface TransformSearchOptions {
	scoreFn: ScoreFunction;
	/** Only consider offsets within ±maxAbsOffset ms (no limit when omitted) */
	maxAbsOffset?: TimeDelta;
	/** Ratios to try; defaults to FRAMERATE_RATIOS. Must include 1. */
	ratios?: readonly number[];
}

type ScoredTransform = TimeTransform & { score: number };

/** Apply a transform to one timestamp. */
export function applyTransform(ms: number, transform: TimeTransform): number {
	return Math.round(ms * transform.ratio) + transform.delta;
}

/**
 * Find the framerate ratio and offset that best align `inSpans` to `refSpans`.
 *
 * @param refSpans - Reference spans, prepared (sorted, non-overlapping)
 * @param inSpans - The subtitle's raw cue spans, in their original timing
 */
export function findBestTransform(
	refSpans: TimeSpan[],
	inSpans: TimeSpan[],
	options: TransformSearchOptions
): TransformSearchResult {
	const { scoreFn, maxAbsOffset } = options;
	const ratios = options.ratios ?? FRAMERATE_RATIOS;

	const identitySpans = prepareTimeSpans(inSpans).spans;
	const baselineScore = computeScoreAtOffset(refSpans, identitySpans, 0, scoreFn);

	let identity: ScoredTransform | null = null;
	let best: ScoredTransform | null = null;

	for (const ratio of ratios) {
		const prepared =
			ratio === 1
				? identitySpans
				: prepareTimeSpans(inSpans.map((span) => scaleSpan(span, ratio))).spans;
		if (prepared.length === 0) continue;

		const result = alignNosplit(refSpans, prepared, scoreFn, { maxAbsOffset });
		if (
			maxAbsOffset !== undefined &&
			Math.abs(result.delta) >= maxAbsOffset - WINDOW_EDGE_MARGIN_MS
		) {
			continue;
		}
		const candidate = { ratio, delta: result.delta, score: result.score };

		if (ratio === 1) identity = candidate;
		if (!best || candidate.score > best.score) best = candidate;
	}

	// Prefer a plain offset unless a framerate change is clearly better.
	if (best && identity && best.ratio !== 1 && best.score < identity.score * (1 + RATIO_MIN_GAIN)) {
		best = identity;
	}

	if (!best || best.score <= baselineScore * (1 + BASELINE_MIN_GAIN)) {
		return { ratio: 1, delta: 0, score: baselineScore, baselineScore, applied: false };
	}

	return { ...best, baselineScore, applied: true };
}
