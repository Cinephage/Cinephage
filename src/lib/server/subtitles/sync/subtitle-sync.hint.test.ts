import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimeSpan } from './types.js';

// Speech segments stand in for the video's audio: no ffmpeg in unit tests.
const speech = vi.hoisted(() => ({ spans: [] as TimeSpan[] }));
vi.mock('./vad.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./vad.js')>()),
	extractSpeechSegments: vi.fn(async () => speech.spans)
}));

const { syncSubtitles } = await import('./subtitle-sync.js');
const { msToSrtTime, parseSrtCues } = await import('./parsers.js');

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

const shift = (spans: TimeSpan[], ms: number) =>
	spans.map((s) => ({ start: s.start + ms, end: s.end + ms }));

function toSrt(spans: TimeSpan[]): string {
	return spans
		.map((s, i) => `${i + 1}\n${msToSrtTime(s.start)} --> ${msToSrtTime(s.end)}\nLine ${i + 1}`)
		.join('\n\n');
}

describe('syncSubtitles with a synced sibling subtitle as hint', () => {
	let dir: string;
	const truth = makeCues(300);

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-sync-hint-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	async function run(input: TimeSpan[], hint: TimeSpan[]) {
		const subtitlePath = join(dir, 'in.srt');
		const hintSubtitlePath = join(dir, 'sibling.srt');
		const outputPath = join(dir, 'out.srt');
		await writeFile(subtitlePath, toSrt(input));
		await writeFile(hintSubtitlePath, toSrt(hint));
		const result = await syncSubtitles({
			referenceType: 'video',
			referencePath: join(dir, 'video.mkv'),
			subtitlePath,
			outputPath,
			hintSubtitlePath
		});
		return { result, output: parseSrtCues(await readFile(outputPath, 'utf-8')) };
	}

	it('applies the sibling alignment when the audio is ambiguous but confirms it', async () => {
		// Two equally strong audio matches (the same speech 60 s apart): the
		// audio alone cannot choose, so it applies nothing.
		speech.spans = [...truth, ...shift(truth, 60_000)];
		const input = shift(truth, 30_000);

		const { result, output } = await run(input, truth);

		expect(result.success).toBe(true);
		expect(result.unchanged).toBe(false);
		expect(result.offsetMs).toBe(-30_000);
		output.forEach((cue, i) => expect(cue.startTime).toBe(truth[i].start));
	});

	it('ignores a sibling that was itself synced wrongly', async () => {
		// The subtitle is already right; the sibling is 90 s off.
		speech.spans = truth;

		const { result, output } = await run(truth, shift(truth, 90_000));

		expect(result.success).toBe(true);
		expect(result.unchanged).toBe(true);
		expect(output.map((cue) => cue.startTime)).toEqual(truth.map((s) => s.start));
	});

	it('does not follow a sibling beyond the offset limit', async () => {
		speech.spans = [...truth, ...shift(truth, 60_000)];
		// 4.5 minutes off, as a wrongly synced sibling can be.
		const input = shift(truth, 270_000);

		const { result } = await run(input, truth);

		expect(result.unchanged).toBe(true);
	});
});
