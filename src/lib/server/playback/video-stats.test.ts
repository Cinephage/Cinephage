import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getFfmpegPath, probeFfmpeg } from './ffmpeg.js';
import {
	clearVideoStatsCache,
	frameCountFromTail,
	parseFrameRate,
	parseVideoMetadataJson,
	parseVideoStatsJson,
	resolveVideoStats
} from './video-stats.js';

describe('parseFrameRate', () => {
	it('parses rationals and decimals, rejecting zero denominators', () => {
		expect(parseFrameRate('24000/1001')).toBeCloseTo(23.976, 3);
		expect(parseFrameRate('25/1')).toBe(25);
		expect(parseFrameRate('23.976')).toBeCloseTo(23.976, 3);
		expect(parseFrameRate('30/0')).toBeNull();
		expect(parseFrameRate('')).toBeNull();
		expect(parseFrameRate(undefined)).toBeNull();
	});
});

describe('parseVideoStatsJson', () => {
	it('reads the first video stream and format duration', () => {
		const json = JSON.stringify({
			streams: [{ r_frame_rate: '13978/583', nb_read_packets: '213098' }],
			format: { duration: '8888.064000' }
		});
		const stats = parseVideoStatsJson(json)!;
		expect(stats.frameCount).toBe(213098);
		expect(stats.fps).toBeCloseTo(23.976, 3);
		expect(stats.durationSec).toBeCloseTo(8888.064, 3);
		expect(parseVideoStatsJson('{"streams":[]}')).toBeNull();
		expect(parseVideoStatsJson('not json')).toBeNull();
	});
});

const ffmpeg = await probeFfmpeg();
const describeWithFfmpeg = ffmpeg.available ? describe : describe.skip;

describeWithFfmpeg('resolveVideoStats (real ffmpeg)', () => {
	let dir = '';
	let clip = '';

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'cinephage-vstats-'));
		clip = join(dir, 'clip.mkv');
		execFileSync(getFfmpegPath(), [
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			'-f',
			'lavfi',
			'-i',
			'testsrc2=size=160x90:rate=24000/1001:duration=12.012',
			'-c:v',
			'libx264',
			'-preset',
			'ultrafast',
			'-pix_fmt',
			'yuv420p',
			clip
		]);
	});

	afterAll(() => {
		clearVideoStatsCache();
		rmSync(dir, { recursive: true, force: true });
	});

	it('returns the exact rational fps and packet count', async () => {
		const stats = await resolveVideoStats(clip);
		expect(stats).not.toBeNull();
		expect(stats!.fps).toBeCloseTo(24000 / 1001, 4);
		expect(stats!.frameCount).toBe(288);
		expect(stats!.durationSec).toBeCloseTo(12.012, 2);
		expect(await resolveVideoStats(join(dir, 'missing.mkv'))).toBeNull();
	});
});

describe('frameCountFromTail', () => {
	it('counts up to the last frame, whatever the packet order', () => {
		expect(frameCountFromTail('11.8\n11.958\n11.917\n', 24)).toBe(288);
		expect(frameCountFromTail('N/A\n', 24)).toBeNull();
	});
});

describe('parseVideoMetadataJson', () => {
	it('reads the MKV NUMBER_OF_FRAMES tag without counting packets', () => {
		const json = JSON.stringify({
			streams: [{ r_frame_rate: '25/1', tags: { NUMBER_OF_FRAMES: '166858' } }],
			format: { duration: '6674.336000' }
		});
		expect(parseVideoMetadataJson(json)).toEqual({
			fps: 25,
			frameCount: 166858,
			durationSec: 6674.336
		});
	});

	it('reads the tag with a language suffix', () => {
		const json = JSON.stringify({
			streams: [{ r_frame_rate: '24/1', tags: { 'NUMBER_OF_FRAMES-eng': '139296' } }]
		});
		expect(parseVideoMetadataJson(json)?.frameCount).toBe(139296);
	});

	it('reads MP4 nb_frames and rejects metadata without a frame count', () => {
		const mp4 = JSON.stringify({
			streams: [{ r_frame_rate: '24000/1001', nb_frames: '3223' }],
			format: { duration: '134.3' }
		});
		expect(parseVideoMetadataJson(mp4)?.frameCount).toBe(3223);
		expect(
			parseVideoMetadataJson(JSON.stringify({ streams: [{ r_frame_rate: '25/1' }] }))
		).toBeNull();
	});
});
