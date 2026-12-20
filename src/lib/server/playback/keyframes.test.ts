import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getFfmpegPath, probeFfmpeg } from './ffmpeg.js';
import { findKeyframeAtOrBefore, parseKeyframePackets } from './keyframes.js';

describe('parseKeyframePackets', () => {
	it('keeps only keyframe packet times in ascending order', () => {
		const stdout = [
			'0.000000,K__',
			'0.040000,___',
			'4.000000,K__',
			'5.000000,___',
			'8.000000,K__',
			''
		].join('\n');
		expect(parseKeyframePackets(stdout)).toEqual([0, 4, 8]);
	});

	it('ignores unparsable or placeholder timestamps', () => {
		expect(parseKeyframePackets('N/A,K__\n,___\n2.5,K__\n')).toEqual([2.5]);
	});
});

const ffmpeg = await probeFfmpeg();
const describeWithFfmpeg = ffmpeg.available ? describe : describe.skip;

describeWithFfmpeg('findKeyframeAtOrBefore (real ffmpeg)', () => {
	let dir: string;
	let clip: string;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'cinephage-keyframes-'));
		clip = join(dir, 'gop.mp4');
		// 20 s at 25 fps with a 2 s GOP (keyframes at 0, 2, 4, …).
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

	it('returns the last keyframe at or before the target', async () => {
		const atFive = await findKeyframeAtOrBefore(clip, 5);
		expect(atFive).not.toBeNull();
		expect(atFive!).toBeCloseTo(4, 3);

		const exact = await findKeyframeAtOrBefore(clip, 8);
		expect(exact!).toBeCloseTo(8, 3);
	});

	it('returns 0 for a target before the first keyframe and for position 0', async () => {
		expect(await findKeyframeAtOrBefore(clip, 1.5)).toBe(0);
		expect(await findKeyframeAtOrBefore(clip, 0)).toBe(0);
	});

	it('returns null when the file has no readable keyframes', async () => {
		expect(await findKeyframeAtOrBefore(join(dir, 'missing.mkv'), 10)).toBeNull();
	});
});
