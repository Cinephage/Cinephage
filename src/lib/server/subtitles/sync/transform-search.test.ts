import { describe, it, expect } from 'vitest';
import {
	applyTransform,
	findBestTransform,
	FRAMERATE_RATIOS,
	RUNNER_UP_EXCLUSION_MS,
	RUNNER_UP_MIN_PROMINENCE,
	runnerUpScore,
	type TimeTransform
} from './transform-search.js';
import { computeScoreAtOffset } from './align-nosplit.js';
import { prepareTimeSpans } from './prepare.js';
import { standardScoring } from './scoring.js';
import type { TimeSpan } from './types.js';

const FILM_FPS = 24000 / 1001;

/** Deterministic, irregular dialogue-like spans (seeded LCG). */
function makeCues(count: number, seed = 42): TimeSpan[] {
	let state = seed;
	const next = () => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state / 2147483648;
	};

	const spans: TimeSpan[] = [];
	let t = 5_000;
	for (let i = 0; i < count; i++) {
		const length = 800 + Math.round(next() * 3_200);
		spans.push({ start: t, end: t + length });
		t += length + 300 + Math.round(next() * 6_000);
	}
	return spans;
}

/** Spans as a subtitle would have them if `transform` maps them back onto `ref`. */
function distort(ref: TimeSpan[], transform: TimeTransform): TimeSpan[] {
	// Inverse of t' = t·ratio + delta
	return ref.map((span) => ({
		start: Math.round((span.start - transform.delta) / transform.ratio),
		end: Math.round((span.end - transform.delta) / transform.ratio)
	}));
}

function prepared(spans: TimeSpan[]): TimeSpan[] {
	return prepareTimeSpans(spans).spans;
}

describe('transform-search', () => {
	describe('applyTransform', () => {
		it('scales then shifts', () => {
			expect(applyTransform(1_000, { ratio: 1.5, delta: 250 })).toBe(1_750);
			expect(applyTransform(1_000, { ratio: 1, delta: -400 })).toBe(600);
		});
	});

	describe('FRAMERATE_RATIOS', () => {
		it('starts with identity and pairs every ratio with its inverse', () => {
			expect(FRAMERATE_RATIOS[0]).toBe(1);
			for (const ratio of FRAMERATE_RATIOS) {
				expect(FRAMERATE_RATIOS.some((other) => Math.abs(other * ratio - 1) < 1e-12)).toBe(true);
			}
		});
	});

	describe('identityDelta', () => {
		it('gives the plain offset even when a split keeps it from being applied', () => {
			const ref = makeCues(400);
			// First half 3 s late, second half 40 s late: two peaks of similar height.
			const inSpans = ref.map((span, i) => {
				const shift = i < 200 ? 3_000 : 40_000;
				return { start: span.start + shift, end: span.end + shift };
			});
			const result = findBestTransform(prepared(ref), inSpans, { scoreFn: standardScoring });
			expect(result.applied).toBe(false);
			expect(result.delta).toBe(0);
			expect([-3_000, -40_000]).toContain(result.identityDelta);
		});
	});

	describe('runnerUpScore', () => {
		const ref = makeCues(400);
		const spans = prepared(ref);

		it('ignores the best peak itself and finds the strongest competitor', () => {
			// Perfectly aligned: best at 0, one point per cue (400).
			const competitor = runnerUpScore(spans, spans, standardScoring, 0, 60_000);
			expect(competitor).toBeGreaterThan(0);
			expect(400 / competitor).toBeGreaterThan(RUNNER_UP_MIN_PROMINENCE);
		});

		it('searches only outside the exclusion zone around the best offset', () => {
			const atBest = runnerUpScore(spans, spans, standardScoring, 0, 60_000);
			// Any offset beyond the exclusion zone scores no more than the runner-up.
			for (const offset of [
				-45_000,
				-RUNNER_UP_EXCLUSION_MS - 1,
				RUNNER_UP_EXCLUSION_MS + 1,
				52_000
			]) {
				expect(computeScoreAtOffset(spans, spans, offset, standardScoring)).toBeLessThanOrEqual(
					atBest + 1e-9
				);
			}
		});

		it('returns 0 when the exclusion zone covers the whole window', () => {
			expect(runnerUpScore(spans, spans, standardScoring, 0, RUNNER_UP_EXCLUSION_MS)).toBe(0);
		});
	});

	describe('findBestTransform', () => {
		const ref = makeCues(400);

		it('leaves an already aligned subtitle untouched', () => {
			const result = findBestTransform(prepared(ref), ref, { scoreFn: standardScoring });
			expect(result.applied).toBe(false);
			expect(result.ratio).toBe(1);
			expect(result.delta).toBe(0);
		});

		it('finds a plain offset', () => {
			const input = distort(ref, { ratio: 1, delta: -3_500 });
			const result = findBestTransform(prepared(ref), input, { scoreFn: standardScoring });
			expect(result.applied).toBe(true);
			expect(result.ratio).toBe(1);
			expect(result.delta).toBe(-3_500);
			expect(result.score).toBeGreaterThan(result.baselineScore);
		});

		it.each([
			['25 → 23.976 fps', 25 / FILM_FPS],
			['23.976 → 25 fps', FILM_FPS / 25],
			['24 → 23.976 fps', 24 / FILM_FPS]
		])('corrects a framerate mismatch (%s) plus an offset', (_label, ratio) => {
			const input = distort(ref, { ratio, delta: 1_200 });
			const result = findBestTransform(prepared(ref), input, { scoreFn: standardScoring });

			expect(result.applied).toBe(true);
			expect(result.ratio).toBeCloseTo(ratio, 12);
			expect(Math.abs(result.delta - 1_200)).toBeLessThanOrEqual(5);

			// Every cue lands back on its reference within a few ms, end of file included.
			input.forEach((span, i) => {
				expect(Math.abs(applyTransform(span.start, result) - ref[i].start)).toBeLessThanOrEqual(5);
				expect(Math.abs(applyTransform(span.end, result) - ref[i].end)).toBeLessThanOrEqual(5);
			});
		});

		it('never applies an offset beyond maxAbsOffset', () => {
			// The true offset is 5 minutes: out of reach with a 1-minute cap.
			const input = distort(ref, { ratio: 1, delta: 300_000 });
			const result = findBestTransform(prepared(ref), input, {
				scoreFn: standardScoring,
				maxAbsOffset: 60_000
			});
			expect(Math.abs(result.delta)).toBeLessThanOrEqual(60_000);
			expect(result.delta).not.toBe(300_000);
		});

		it.each([60_500, 61_000, -61_000])(
			'never applies a peak truncated at the window edge (true offset %i ms)',
			(delta) => {
				// Just beyond the cap, the capped search tops out exactly at the
				// window edge; that value is not an alignment (seen on a real video:
				// a +200 s subtitle was moved +120 s, the wrong way).
				const input = distort(ref, { ratio: 1, delta });
				const result = findBestTransform(prepared(ref), input, {
					scoreFn: standardScoring,
					maxAbsOffset: 60_000,
					ratios: [1]
				});
				expect(result.applied).toBe(false);
				expect(result.delta).toBe(0);
			}
		);

		it.each([75_000, -75_000, 130_000, 200_000, -200_000])(
			'does not apply a noise peak when the true offset (%i ms) is far beyond maxAbsOffset',
			(delta) => {
				// The subtitle as it is scores at noise level, so a noise peak
				// (often at another framerate ratio) easily beats that baseline; it
				// must also stand clear of its runner-up. Real videos showed 84-106
				// noise peaks applied against a ~60 baseline, a true alignment ~139.
				for (const seed of [42, 7, 99]) {
					const cues = makeCues(400, seed);
					const input = distort(cues, { ratio: 1, delta });
					const result = findBestTransform(prepared(cues), input, {
						scoreFn: standardScoring,
						maxAbsOffset: 60_000
					});
					expect(result.applied).toBe(false);
					expect(result.delta).toBe(0);
					expect(result.ratio).toBe(1);
				}
			}
		);

		it('reports a true alignment well clear of its runner-up', () => {
			const input = distort(ref, { ratio: 25 / FILM_FPS, delta: -2_000 });
			const result = findBestTransform(prepared(ref), input, {
				scoreFn: standardScoring,
				maxAbsOffset: 60_000
			});
			expect(result.applied).toBe(true);
			expect(result.candidateScore).toBe(result.score);
			expect(result.runnerUpScore).toBeGreaterThan(0);
			expect(result.score).toBeGreaterThan(result.runnerUpScore * RUNNER_UP_MIN_PROMINENCE);
		});

		it('reports the rejected candidate and its runner-up when it leaves a subtitle untouched', () => {
			const input = distort(ref, { ratio: 1, delta: 200_000 });
			const result = findBestTransform(prepared(ref), input, {
				scoreFn: standardScoring,
				maxAbsOffset: 60_000
			});
			expect(result.applied).toBe(false);
			expect(result.score).toBe(result.baselineScore);
			expect(result.candidateScore).toBeGreaterThan(0);
		});

		it('still applies an offset just inside maxAbsOffset', () => {
			const input = distort(ref, { ratio: 1, delta: -58_000 });
			const result = findBestTransform(prepared(ref), input, {
				scoreFn: standardScoring,
				maxAbsOffset: 60_000
			});
			expect(result.applied).toBe(true);
			expect(result.delta).toBe(-58_000);
		});

		it('still finds an offset inside maxAbsOffset', () => {
			const input = distort(ref, { ratio: 1, delta: 45_000 });
			const result = findBestTransform(prepared(ref), input, {
				scoreFn: standardScoring,
				maxAbsOffset: 60_000
			});
			expect(result.applied).toBe(true);
			expect(result.delta).toBe(45_000);
		});
	});
});
