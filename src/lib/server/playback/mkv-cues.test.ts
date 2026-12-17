import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getFfmpegPath, probeFfmpeg } from './ffmpeg.js';
import { readMkvCueData } from './mkv-cues.js';
import { listKeyframes } from './keyframes.js';

const ffmpeg = await probeFfmpeg();
const describeWithFfmpeg = ffmpeg.available ? describe : describe.skip;

describeWithFfmpeg('readMkvCueData (real ffmpeg)', () => {
	let dir = '';
	let clip = '';

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'cinephage-cues-'));
		clip = join(dir, 'gop.mkv');
		// 20 s at 25 fps with a forced 2 s GOP (keyframes at 0, 2, 4, …).
		execFileSync(getFfmpegPath(), [
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			'-f',
			'lavfi',
			'-i',
			'testsrc2=size=160x90:rate=25:duration=20',
			'-c:v',
			'libx264',
			'-preset',
			'ultrafast',
			'-g',
			'50',
			'-keyint_min',
			'50',
			'-sc_threshold',
			'0',
			'-pix_fmt',
			'yuv420p',
			clip
		]);
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it('reads keyframes and duration that match an ffprobe packet scan', async () => {
		const cues = await readMkvCueData(clip);
		expect(cues).not.toBeNull();
		expect(cues!.durationSec).toBeGreaterThan(19.5);
		expect(cues!.keyframesSec).toHaveLength(10);
		expect(cues!.keyframesSec[0]).toBeCloseTo(0, 3);
		expect(cues!.keyframesSec[1]).toBeCloseTo(2, 3);

		const scanned = await listKeyframes(clip);
		expect(scanned).not.toBeNull();
		expect(scanned!.length).toBe(cues!.keyframesSec.length);
		for (let i = 0; i < scanned!.length; i += 1) {
			expect(Math.abs(scanned![i] - cues!.keyframesSec[i])).toBeLessThan(0.002);
		}
	});

	it('returns null for non-MKV or missing files', async () => {
		expect(await readMkvCueData(join(dir, 'missing.mkv'))).toBeNull();
		expect(await readMkvCueData(join(dir, 'missing.mp4'))).toBeNull();
	});
});
