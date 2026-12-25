import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimeSpan } from './types.js';

// No ffmpeg in unit tests: the embedded track and the audio are both stand-ins.
const media = vi.hoisted(() => ({ track: null as TimeSpan[] | null, speech: [] as TimeSpan[] }));
vi.mock('./embedded-tracks.js', () => ({
	findEmbeddedReference: vi.fn(async () =>
		media.track
			? {
					track: { index: 3, codec: 'hdmv_pgs_subtitle', kind: 'image', language: 'fr' },
					spans: media.track
				}
			: null
	)
}));
vi.mock('./vad.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./vad.js')>()),
	extractSpeechSegments: vi.fn(async () => media.speech)
}));

const { syncSubtitles, boundSplitDeltas } = await import('./subtitle-sync.js');
const { msToSrtTime, parseSrtCues } = await import('./parsers.js');
const { findEmbeddedReference } = await import('./embedded-tracks.js');
const { extractSpeechSegments } = await import('./vad.js');

/** Deterministic, irregular cues spread over ~25 minutes. */
function makeCues(count: number): TimeSpan[] {
	let state = 4321;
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

// The real alignment runs on 300 cues: a few seconds alone, well past the
// default 15 s on a CI runner busy with the whole suite.
describe('syncSubtitles against an embedded subtitle track', { timeout: 60_000 }, () => {
	let dir: string;
	const truth = makeCues(300);

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-sync-embedded-'));
		media.track = null;
		media.speech = [];
		vi.mocked(findEmbeddedReference).mockClear();
		vi.mocked(extractSpeechSegments).mockClear();
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	async function run(input: TimeSpan[], extra: { useEmbeddedTracks?: boolean } = {}) {
		const subtitlePath = join(dir, 'in.srt');
		const outputPath = join(dir, 'out.srt');
		await writeFile(subtitlePath, toSrt(input));
		const result = await syncSubtitles({
			referenceType: 'video',
			referencePath: join(dir, 'video.mkv'),
			subtitlePath,
			outputPath,
			subtitleLanguage: 'fr',
			...extra
		});
		return { result, output: parseSrtCues(await readFile(outputPath, 'utf-8')) };
	}

	it('fixes a framerate drift and a cut scene that one offset cannot', async () => {
		media.track = truth;
		// Timed at 25 fps for a cut without the 6 s scene before cue 150.
		const ratio = 23.976 / 25;
		const input = truth.map((s, i) => {
			const cut = i >= 150 ? 6_000 : 0;
			return {
				start: Math.round((s.start - cut) * ratio),
				end: Math.round((s.end - cut) * ratio)
			};
		});

		const { result, output } = await run(input);

		expect(result.success).toBe(true);
		expect(result.referenceSource).toBe('embedded');
		expect(result.unchanged).toBe(false);
		expect(result.splitCount).toBeGreaterThan(1);
		expect(result.framerateRatio).toBeCloseTo(25 / 23.976, 4);
		const errors = output.map((cue, i) => Math.abs(cue.startTime - truth[i].start));
		const close = errors.filter((e) => e <= 100).length;
		expect(close / truth.length).toBeGreaterThan(0.95);
		expect(vi.mocked(extractSpeechSegments)).not.toHaveBeenCalled();
	});

	it('leaves a subtitle that already matches the track as it is', async () => {
		media.track = truth;

		const { result } = await run(truth);

		expect(result.referenceSource).toBe('embedded');
		expect(result.unchanged).toBe(true);
	});

	it('falls back to the audio when the video has no usable track', async () => {
		media.speech = truth;
		const input = truth.map((s) => ({ start: s.start + 7_000, end: s.end + 7_000 }));

		const { result } = await run(input);

		expect(result.referenceSource).toBe('audio');
		expect(result.splitCount).toBe(1);
		expect(result.offsetMs).toBe(-7_000);
		expect(vi.mocked(extractSpeechSegments)).toHaveBeenCalledTimes(1);
	});

	it('does not look for a track when told not to', async () => {
		media.track = truth;
		media.speech = truth;

		const { result } = await run(truth, { useEmbeddedTracks: false });

		expect(result.referenceSource).toBe('audio');
		expect(vi.mocked(findEmbeddedReference)).not.toHaveBeenCalled();
	});

	it('refuses a subtitle whose cues an earlier shift stacked at 00:00:00', async () => {
		media.track = truth;
		const input = truth.map((s, i) => (i < 5 ? { start: 0, end: 0 } : s));

		const subtitlePath = join(dir, 'in.srt');
		await writeFile(subtitlePath, toSrt(input));
		const result = await syncSubtitles({
			referenceType: 'video',
			referencePath: join(dir, 'video.mkv'),
			subtitlePath,
			outputPath: join(dir, 'out.srt')
		});

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/collapsed at 00:00:00/);
	});

	it('leaves a subtitle that matches no stretch of the track as it is', async () => {
		// Another film's subtitle: no offset lines it up, so split mode would only
		// stitch together chance overlaps.
		media.track = truth;
		const input = makeCues(300).map((s, i) => {
			const jitter = ((i * 7919) % 13) * 900;
			return { start: s.start * 0.7 + jitter, end: s.end * 0.7 + jitter };
		});

		const { result } = await run(input);

		expect(result.referenceSource).toBe('embedded');
		expect(result.unchanged).toBe(true);
	});

	it('keeps runs of cues the track does not have near the rest', async () => {
		// The track lacks the last 40 cues; the subtitle is 2 s late throughout.
		media.track = truth.slice(0, 260);
		const input = truth.map((s) => ({ start: s.start + 2_000, end: s.end + 2_000 }));

		const { result, output } = await run(input);

		expect(result.referenceSource).toBe('embedded');
		const shifts = output.map((cue, i) => cue.startTime - input[i].start);
		expect(Math.max(...shifts.map((d) => Math.abs(d + 2_000)))).toBeLessThanOrEqual(120_000);
	});
});

describe('boundSplitDeltas', () => {
	it('gives a cue far from the median shift its nearest neighbour inside the bound', () => {
		expect(boundSplitDeltas([-800, -800, -700, 180_000, 175_000, -600], 120_000)).toEqual([
			-800, -800, -700, -700, -600, -600
		]);
	});

	it('leaves shifts within the bound alone', () => {
		expect(boundSplitDeltas([4_900, 4_900, -800, -9_600], 120_000)).toEqual([
			4_900, 4_900, -800, -9_600
		]);
	});
});
