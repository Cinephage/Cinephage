/**
 * Constant-Offset (No-Split) Alignment
 *
 * Port of alass-core `align_constant_delta`, `align_constant_delta_bucket_sort`,
 * and `align_constant_delta_merge_sort` from alass.rs to TypeScript.
 *
 * Finds the single best constant time offset to apply to all incorrect subtitle
 * spans so they best match the reference spans.
 *
 * Two strategies are available and auto-selected based on data density:
 *
 * 1. **Bucket sort** (dense): Allocates an array spanning the full offset range,
 *    accumulates delta-delta values at changepoints, then sweeps to find the max.
 *    O(n*m + range) time, O(range) memory.
 *
 * 2. **Merge sort** (sparse): Collects all changepoints, sorts them, then sweeps.
 *    O(n*m * log(n*m)) time, O(n*m) memory.
 *
 * The auto selector uses the same heuristic as alass: if the number of entries
 * (4 * n * m) exceeds 10% of the offset range, use bucket sort.
 */

import type { TimeSpan, TimeDelta, ScoreFunction, NosplitResult } from './types.js';
import { computeRatingDeltaDelta } from './scoring.js';

/**
 * Maximum offset range (in ms) for which bucket sort will be used.
 * Above this threshold the range is swept one window of this size at a time.
 * 2,000,000 ms = ~33 minutes of offset range → Float64Array of ~16MB.
 */
const MAX_BUCKET_SORT_RANGE = 2_000_000;

/**
 * Compute the offset bounds for alignment.
 * Returns [minOffset, maxOffset] - the range of possible constant offsets.
 *
 * Port of alass-core `Aligner::get_offsets_bounds`.
 */
export function getOffsetBounds(refSpans: TimeSpan[], inSpans: TimeSpan[]): [TimeDelta, TimeDelta] {
	const inStart = inSpans[0].start;
	const inEnd = inSpans[inSpans.length - 1].end;
	const refStart = refSpans[0].start;
	const refEnd = refSpans[refSpans.length - 1].end;

	return [refStart - inEnd, refEnd - inStart];
}

/**
 * Bucket the rating changepoints of every span pair for offsets in
 * [minOffset, minOffset + len].
 *
 * Changepoints that fall before the window still shape the rating inside it
 * (rating(σ) = Σ dd_c · max(0, σ − c)), so they are folded into the starting
 * slope and rating instead of being dropped.
 */
function accumulateChangepoints(
	refSpans: TimeSpan[],
	inSpans: TimeSpan[],
	scoreFn: ScoreFunction,
	minOffset: TimeDelta,
	len: number
): { deltas: Float64Array; initialSlope: number; initialRating: number } {
	// One delta-delta entry per millisecond offset
	const deltas = new Float64Array(len + 1);
	let initialSlope = 0;
	let initialRating = 0;

	const addChangepoint = (cp: number, dd: number) => {
		if (cp < 0) {
			initialSlope += dd;
			initialRating -= dd * cp;
		} else if (cp <= len) {
			deltas[cp] += dd;
		}
	};

	for (const refSpan of refSpans) {
		for (const inSpan of inSpans) {
			// Four changepoints per pair (trapezoidal shape), relative to minOffset.
			// cp1 is the earliest and cp4 the latest of the four.
			const cp1 = refSpan.start - inSpan.end - minOffset;
			const cp4 = refSpan.end - inSpan.start - minOffset;

			// A trapezoid wholly before the window nets out to zero inside it,
			// and one wholly after the window never reaches it.
			if (cp4 < 0 || cp1 > len) continue;

			const dd = computeRatingDeltaDelta(
				inSpan.end - inSpan.start,
				refSpan.end - refSpan.start,
				scoreFn
			);
			if (dd === 0) continue;

			addChangepoint(cp1, dd);
			addChangepoint(refSpan.end - inSpan.end - minOffset, -dd);
			addChangepoint(refSpan.start - inSpan.start - minOffset, -dd);
			addChangepoint(cp4, dd);
		}
	}

	return { deltas, initialSlope, initialRating };
}

/**
 * Bucket-sort based constant-offset alignment.
 *
 * With `window`, only offsets inside [window[0], window[1]] are considered;
 * if no positive rating lies inside it the result is offset 0, score 0.
 *
 * Allocates a flat array for all possible offsets, accumulates the
 * second-derivative (delta-delta) at each changepoint, then integrates
 * twice (delta-delta → delta → rating) to find the global maximum.
 *
 * Port of alass-core `align_constant_delta_bucket_sort`.
 */
export function alignConstantDeltaBucketSort(
	refSpans: TimeSpan[],
	inSpans: TimeSpan[],
	scoreFn: ScoreFunction,
	window?: [TimeDelta, TimeDelta]
): NosplitResult {
	const [boundsMin, boundsMax] = getOffsetBounds(refSpans, inSpans);
	const minOffset = window ? Math.max(boundsMin, window[0]) : boundsMin;
	const maxOffset = window ? Math.min(boundsMax, window[1]) : boundsMax;
	const len = maxOffset - minOffset;

	if (len <= 0) {
		return window ? { delta: 0, score: 0 } : { delta: minOffset, score: 0 };
	}

	const { deltas, initialSlope, initialRating } = accumulateChangepoints(
		refSpans,
		inSpans,
		scoreFn,
		minOffset,
		len
	);

	// Integrate delta-delta → delta → rating, tracking maximum.
	// At the top of each iteration `rating` is the rating at offset sigma.
	let slope = initialSlope;
	let rating = initialRating;
	let maxRating = 0;
	let bestOffset = window ? 0 : minOffset;

	for (let sigma = 0; sigma <= len; sigma++) {
		if (rating > maxRating) {
			maxRating = rating;
			bestOffset = sigma + minOffset;
		}
		slope += deltas[sigma];
		rating += slope;
	}

	return { delta: bestOffset, score: maxRating };
}

/**
 * Alignment score of `inSpans` shifted by a fixed `delta` against `refSpans`.
 *
 * Equals the rating curve that the aligners maximise, evaluated at one
 * offset: Σ score(ref, in) · overlap / min(len). Both inputs must be sorted
 * and non-overlapping (as `prepareTimeSpans` returns them).
 */
export function computeScoreAtOffset(
	refSpans: TimeSpan[],
	inSpans: TimeSpan[],
	delta: TimeDelta,
	scoreFn: ScoreFunction
): number {
	let total = 0;
	let first = 0;

	for (const inSpan of inSpans) {
		const start = inSpan.start + delta;
		const end = inSpan.end + delta;
		const inLen = end - start;

		while (first < refSpans.length && refSpans[first].end <= start) first++;

		for (let j = first; j < refSpans.length && refSpans[j].start < end; j++) {
			const refSpan = refSpans[j];
			const overlap = Math.min(end, refSpan.end) - Math.max(start, refSpan.start);
			if (overlap <= 0) continue;
			total += overlap * computeRatingDeltaDelta(inLen, refSpan.end - refSpan.start, scoreFn);
		}
	}

	return total;
}

/**
 * Merge-sort based constant-offset alignment.
 *
 * Collects all changepoints as (time, delta-delta) pairs, sorts by time,
 * then sweeps to find the global maximum. Better than bucket sort when
 * the offset range is very large but the number of span pairs is small.
 *
 * Port of alass-core `align_constant_delta_merge_sort`.
 */
export function alignConstantDeltaMergeSort(
	refSpans: TimeSpan[],
	inSpans: TimeSpan[],
	scoreFn: ScoreFunction
): NosplitResult {
	// For each incorrect span, compute 4 arrays of changepoints (one per ref span),
	// each array already sorted by time because ref spans are sorted.
	// Then merge the 4 arrays for each incorrect span, and finally merge all incorrect spans.

	// Collect changepoints per incorrect span, 4 categories
	const allChangepoints: Array<{ time: number; dd: number }> = [];

	for (const inSpan of inSpans) {
		const rise: Array<{ time: number; dd: number }> = [];
		const up: Array<{ time: number; dd: number }> = [];
		const fall: Array<{ time: number; dd: number }> = [];
		const down: Array<{ time: number; dd: number }> = [];

		for (const refSpan of refSpans) {
			const inLen = inSpan.end - inSpan.start;
			const refLen = refSpan.end - refSpan.start;
			const dd = computeRatingDeltaDelta(inLen, refLen, scoreFn);
			if (dd === 0) continue;

			let riseTime: number, upTime: number, fallTime: number, downTime: number;

			if (inLen < refLen) {
				riseTime = refSpan.start - inLen;
				upTime = refSpan.start;
				fallTime = refSpan.end - inLen;
				downTime = refSpan.end;
			} else {
				riseTime = refSpan.start - inLen;
				upTime = refSpan.end - inLen;
				fallTime = refSpan.start;
				downTime = refSpan.end;
			}

			// Adjust relative to incorrect span start
			rise.push({ time: riseTime - inSpan.start, dd });
			up.push({ time: upTime - inSpan.start, dd: -dd });
			fall.push({ time: fallTime - inSpan.start, dd: -dd });
			down.push({ time: downTime - inSpan.start, dd });
		}

		// Each array is already sorted (ref spans sorted by start)
		// Merge pairs then merge the two halves
		const merged1 = mergeSortedChangepoints(rise, up);
		const merged2 = mergeSortedChangepoints(fall, down);
		const merged = mergeSortedChangepoints(merged1, merged2);

		for (const cp of merged) {
			allChangepoints.push(cp);
		}
	}

	if (allChangepoints.length === 0) {
		const [minOffset] = getOffsetBounds(refSpans, inSpans);
		return { delta: minOffset, score: 0 };
	}

	// Sort all changepoints by time
	allChangepoints.sort((a, b) => a.time - b.time);

	// Sweep to find maximum rating
	let delta = 0;
	let rating = 0;
	let maxRating = 0;
	let bestOffset = allChangepoints[0].time;

	for (let i = 0; i < allChangepoints.length - 1; i++) {
		delta += allChangepoints[i].dd;
		const timeDiff = allChangepoints[i + 1].time - allChangepoints[i].time;
		rating += delta * timeDiff;
		if (rating > maxRating) {
			maxRating = rating;
			bestOffset = allChangepoints[i + 1].time;
		}
	}

	return { delta: bestOffset, score: maxRating };
}

/**
 * Merge two sorted changepoint arrays.
 */
function mergeSortedChangepoints(
	a: Array<{ time: number; dd: number }>,
	b: Array<{ time: number; dd: number }>
): Array<{ time: number; dd: number }> {
	const result: Array<{ time: number; dd: number }> = [];
	let ai = 0;
	let bi = 0;
	while (ai < a.length && bi < b.length) {
		if (a[ai].time <= b[bi].time) {
			result.push(a[ai++]);
		} else {
			result.push(b[bi++]);
		}
	}
	while (ai < a.length) result.push(a[ai++]);
	while (bi < b.length) result.push(b[bi++]);
	return result;
}

/**
 * Bucket-sort alignment over [minOffset, maxOffset], one window of at most
 * MAX_BUCKET_SORT_RANGE at a time: memory stays at one window's array however
 * wide the range, at the cost of one pass over the span pairs per window.
 * The first best offset wins, as in a single sweep.
 */
export function alignConstantDeltaInWindows(
	refSpans: TimeSpan[],
	inSpans: TimeSpan[],
	scoreFn: ScoreFunction,
	minOffset: TimeDelta,
	maxOffset: TimeDelta,
	windowSize: number = MAX_BUCKET_SORT_RANGE
): NosplitResult {
	let best: NosplitResult = { delta: minOffset, score: 0 };
	for (let start = minOffset; start < maxOffset; start += windowSize) {
		const end = Math.min(maxOffset, start + windowSize);
		const result = alignConstantDeltaBucketSort(refSpans, inSpans, scoreFn, [start, end]);
		if (result.score > best.score) best = result;
	}
	return best;
}

/**
 * Auto-selecting constant-offset alignment.
 *
 * Picks bucket sort or merge sort based on the density ratio,
 * matching the heuristic in alass-core `align_constant_delta`.
 *
 * Port of alass-core `Aligner::align_constant_delta`.
 */
export function alignNosplit(
	refSpans: TimeSpan[],
	inSpans: TimeSpan[],
	scoreFn: ScoreFunction,
	options?: {
		/**
		 * Only consider offsets within ±maxAbsOffset ms. Keeps a spurious
		 * far-away peak from winning, and keeps the search to a small bucket
		 * buffer however long the media is.
		 */
		maxAbsOffset?: TimeDelta;
	}
): NosplitResult {
	if (refSpans.length === 0 || inSpans.length === 0) {
		return { delta: 0, score: 0 };
	}

	const maxAbsOffset = options?.maxAbsOffset;
	if (maxAbsOffset !== undefined && maxAbsOffset * 2 <= MAX_BUCKET_SORT_RANGE) {
		return alignConstantDeltaBucketSort(refSpans, inSpans, scoreFn, [-maxAbsOffset, maxAbsOffset]);
	}

	const [minOffset, maxOffset] = getOffsetBounds(refSpans, inSpans);
	const numSlots = maxOffset - minOffset;
	const numEntries = inSpans.length * refSpans.length * 4;

	if (numSlots <= 0) {
		return { delta: minOffset, score: 0 };
	}

	// Too wide for one bucket array: sweep it one window at a time. Merge sort
	// keeps an object per changepoint, four per span pair: on a two-hour film
	// with ~2,800 cues on each side that is 32 million objects, past 2 GB.
	if (numSlots > MAX_BUCKET_SORT_RANGE) {
		return alignConstantDeltaInWindows(refSpans, inSpans, scoreFn, minOffset, maxOffset);
	}

	// Use bucket sort when entries are dense relative to the offset range
	if (numEntries > numSlots * 0.1) {
		return alignConstantDeltaBucketSort(refSpans, inSpans, scoreFn);
	} else {
		return alignConstantDeltaMergeSort(refSpans, inSpans, scoreFn);
	}
}
