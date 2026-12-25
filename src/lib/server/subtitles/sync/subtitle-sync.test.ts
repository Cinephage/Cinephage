import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapDeltasToCues, downsampleSpans, syncSubtitles } from './subtitle-sync.js';
import { msToSrtTime, parseSrtCues } from './parsers.js';
import type { TimeSpan } from './types.js';

/** Deterministic, irregular cues spread over ~25 minutes. */
function makeCues(count: number): TimeSpan[] {
	let state = 1234;
	const next = () => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state / 2147483648;
	};
	const spans: TimeSpan[] = [];
	let t = 4_000;
	for (let i = 0; i < count; i++) {
		const length = 900 + Math.round(next() * 2_800);
		spans.push({ start: t, end: t + length });
		t += length + 400 + Math.round(next() * 5_000);
	}
	return spans;
}

function toSrt(spans: TimeSpan[]): string {
	return spans
		.map((s, i) => `${i + 1}\n${msToSrtTime(s.start)} --> ${msToSrtTime(s.end)}\nLine ${i + 1}`)
		.join('\n\n');
}

describe('syncSubtitles (constant mode, end to end)', () => {
	let dir: string;
	const ref = makeCues(300);

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-sync-test-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	async function run(input: TimeSpan[]) {
		const referencePath = join(dir, 'ref.srt');
		const subtitlePath = join(dir, 'in.srt');
		const outputPath = join(dir, 'out.srt');
		await writeFile(referencePath, toSrt(ref));
		await writeFile(subtitlePath, toSrt(input));

		const result = await syncSubtitles({
			referenceType: 'subtitle',
			referencePath,
			subtitlePath,
			outputPath,
			noSplits: true
		});
		const output = parseSrtCues(await readFile(outputPath, 'utf-8'));
		return { result, output };
	}

	it('keeps the accents of a Windows-1252 subtitle and writes it back as UTF-8', async () => {
		const referencePath = join(dir, 'ref.srt');
		const subtitlePath = join(dir, 'in.srt');
		await writeFile(referencePath, toSrt(ref));
		// Windows-1252 bytes (é = 0xE9, ç = 0xE7), as many providers serve French.
		const shifted = ref.map((s) => ({ start: s.start + 2_000, end: s.end + 2_000 }));
		const latin = toSrt(shifted).replace(/Line (\d+)/g, 'Réplique façonnée $1');
		await writeFile(subtitlePath, Buffer.from(latin, 'latin1'));

		const result = await syncSubtitles({
			referenceType: 'subtitle',
			referencePath,
			subtitlePath,
			noSplits: true
		});

		expect(result.success).toBe(true);
		const written = await readFile(subtitlePath, 'utf-8');
		expect(written).not.toContain('�');
		expect(parseSrtCues(written)[0].text).toBe('Réplique façonnée 1');
	});

	it('repairs a subtitle timed for 25 fps on 23.976 fps media', async () => {
		const ratio = 25 / (24000 / 1001);
		// What a PAL-timed subtitle looks like: compressed by the speed-up, plus an offset.
		const input = ref.map((s) => ({
			start: Math.round((s.start - 1_500) / ratio),
			end: Math.round((s.end - 1_500) / ratio)
		}));

		const { result, output } = await run(input);

		expect(result.success).toBe(true);
		expect(result.unchanged).toBe(false);
		expect(result.framerateRatio).toBeCloseTo(ratio, 12);
		expect(output).toHaveLength(ref.length);
		// Without the ratio the last cues would be off by over a minute.
		output.forEach((cue, i) => {
			expect(Math.abs(cue.startTime - ref[i].start)).toBeLessThanOrEqual(5);
			expect(Math.abs(cue.endTime - ref[i].end)).toBeLessThanOrEqual(5);
		});
	});

	it('leaves an already synced subtitle byte-for-byte untouched', async () => {
		const { result, output } = await run(ref);

		expect(result.success).toBe(true);
		expect(result.unchanged).toBe(true);
		expect(result.offsetMs).toBe(0);
		expect(result.framerateRatio).toBe(1);
		expect(await readFile(join(dir, 'out.srt'), 'utf-8')).toBe(toSrt(ref));
		expect(output.map((c) => c.startTime)).toEqual(ref.map((s) => s.start));
	});
});

describe('subtitle-sync', () => {
	// =========================================================================
	// mapDeltasToCues
	// =========================================================================
	describe('mapDeltasToCues', () => {
		it('should map deltas using index mapping', () => {
			// 3 prepared spans with deltas, indices mapping 4 original cues
			const preparedDeltas = [100, -200, 300];
			const indices = [0, 1, 1, 2]; // cue 1 and 2 map to same prepared span
			const result = mapDeltasToCues(preparedDeltas, indices, 4);
			expect(result).toEqual([100, -200, -200, 300]);
		});

		it('should return 0 for cues beyond indices length', () => {
			const preparedDeltas = [100, 200];
			const indices = [0, 1];
			// 4 cues, but only 2 indices
			const result = mapDeltasToCues(preparedDeltas, indices, 4);
			expect(result).toEqual([100, 200, 0, 0]);
		});

		it('should return 0 for out-of-range prepared indices', () => {
			const preparedDeltas = [100];
			const indices = [0, 5]; // index 5 is beyond preparedDeltas
			const result = mapDeltasToCues(preparedDeltas, indices, 2);
			expect(result).toEqual([100, 0]);
		});

		it('should handle empty inputs', () => {
			const result = mapDeltasToCues([], [], 0);
			expect(result).toEqual([]);
		});

		it('should handle single cue', () => {
			const result = mapDeltasToCues([500], [0], 1);
			expect(result).toEqual([500]);
		});

		it('should handle all cues mapping to same prepared span', () => {
			const preparedDeltas = [42];
			const indices = [0, 0, 0];
			const result = mapDeltasToCues(preparedDeltas, indices, 3);
			expect(result).toEqual([42, 42, 42]);
		});
	});

	// =========================================================================
	// downsampleSpans
	// =========================================================================
	describe('downsampleSpans', () => {
		it('should return input unchanged if already below max', () => {
			const spans: TimeSpan[] = [
				{ start: 0, end: 100 },
				{ start: 200, end: 300 }
			];
			const result = downsampleSpans(spans, 10);
			expect(result).toHaveLength(2);
		});

		it('should return input unchanged if exactly at max', () => {
			const spans: TimeSpan[] = [
				{ start: 0, end: 100 },
				{ start: 200, end: 300 },
				{ start: 400, end: 500 }
			];
			const result = downsampleSpans(spans, 3);
			expect(result).toHaveLength(3);
		});

		it('should merge close spans to reduce count', () => {
			// 10 spans each 100ms wide, separated by 400ms gaps
			const spans: TimeSpan[] = [];
			for (let i = 0; i < 10; i++) {
				spans.push({ start: i * 500, end: i * 500 + 100 });
			}
			const result = downsampleSpans(spans, 5);
			expect(result.length).toBeLessThanOrEqual(5);
		});

		it('should progressively increase merge gap', () => {
			// Many closely-spaced spans
			const spans: TimeSpan[] = [];
			for (let i = 0; i < 100; i++) {
				spans.push({ start: i * 200, end: i * 200 + 100 });
			}
			const result = downsampleSpans(spans, 10);
			expect(result.length).toBeLessThanOrEqual(10);
			// All result spans should be valid (end > start)
			for (const span of result) {
				expect(span.end).toBeGreaterThan(span.start);
			}
		});

		it('should handle single span', () => {
			const spans: TimeSpan[] = [{ start: 0, end: 1000 }];
			const result = downsampleSpans(spans, 1);
			expect(result).toHaveLength(1);
		});

		it('should handle empty input', () => {
			const result = downsampleSpans([], 5);
			expect(result).toEqual([]);
		});
	});
});
