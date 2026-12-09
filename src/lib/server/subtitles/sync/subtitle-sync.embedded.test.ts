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

const { syncSubtitles } = await import('./subtitle-sync.js');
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

describe('syncSubtitles against an embedded subtitle track', () => {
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
});
