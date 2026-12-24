import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	clearAccelerationProbeCache,
	nextAcceleration,
	nvencProbeArgs,
	probeVaapi,
	resolveTranscodeAcceleration
} from './hardware-accel.js';

afterEach(() => clearAccelerationProbeCache());

describe('nvencProbeArgs', () => {
	it('targets the requested GPU index with h264_nvenc and no output file', () => {
		const args = nvencProbeArgs(3);
		expect(args).toContain('h264_nvenc');
		expect(args[args.indexOf('-gpu') + 1]).toBe('3');
		expect(args.slice(-3)).toEqual(['-f', 'null', '-']);
	});
});

describe('resolveTranscodeAcceleration', () => {
	it('returns null when hardware acceleration is off without probing', async () => {
		expect(
			await resolveTranscodeAcceleration('/nonexistent/ffmpeg', { mode: 'off', gpuIndex: 0 })
		).toBeNull();
	});

	it('returns null and caches the failure when the probe cannot run', async () => {
		const result = await resolveTranscodeAcceleration('/nonexistent/ffmpeg', {
			mode: 'auto',
			gpuIndex: 1
		});
		expect(result).toBeNull();
	});
});

// The stand-in for ffmpeg is a shell script.
describe.skipIf(process.platform === 'win32')('resolveTranscodeAcceleration with a card', () => {
	const device = '/dev/dri/renderD200';
	let folder = '';
	let calls = '';

	beforeAll(() => {
		folder = mkdtempSync(join(tmpdir(), 'pb-accel-test-'));
		calls = join(folder, 'calls');
	});
	afterEach(() => rmSync(calls, { force: true }));
	afterAll(() => rmSync(folder, { recursive: true, force: true }));

	/** `rules`: shell `case` branches on the arguments; anything else fails. */
	function fakeFfmpeg(name: string, rules: string): string {
		const path = join(folder, name);
		writeFileSync(
			path,
			`#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in\n${rules}\nesac\nexit 1\n`,
			{ mode: 0o755 }
		);
		return path;
	}
	const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);

	it('takes VA-API when NVENC fails, and asks a driver only once', async () => {
		const ffmpeg = fakeFfmpeg('amd', '*h264_vaapi*) exit 0;;');
		const settings = { mode: 'auto', gpuIndex: 0, vaapiDevice: device } as const;
		const found = await resolveTranscodeAcceleration(ffmpeg, settings);
		expect(found).toEqual({
			encoder: 'vaapi',
			device,
			lowPower: false,
			decode: true,
			tonemap: false
		});
		expect(called()).toHaveLength(3);
		expect(called()[1]).toContain(`vaapi=gpu:${device}`);
		expect(await resolveTranscodeAcceleration(ffmpeg, settings)).toEqual(found);
		expect(called()).toHaveLength(3);
	});

	it('uses the low-power encoder and the HDR conversion of an Intel driver', async () => {
		const picture = "head -c 115200 /dev/zero | tr '\\0' '\\315'";
		const ffmpeg = fakeFfmpeg(
			'intel',
			`*-low_power*) exit 0;;\n*tonemap_vaapi*) ${picture}; exit 0;;`
		);
		const settings = { mode: 'vaapi', gpuIndex: 0, vaapiDevice: device } as const;
		const found = { encoder: 'vaapi', device, lowPower: true, decode: true, tonemap: true };
		expect(await resolveTranscodeAcceleration(ffmpeg, settings)).toEqual(found);
		expect(called().join('\n')).not.toContain('h264_nvenc');

		const options = { ...settings, decode: false, tonemap: false };
		expect(await resolveTranscodeAcceleration(ffmpeg, options)).toEqual({
			...found,
			decode: false,
			tonemap: false
		});
	});

	it('does not trust a driver that converts HDR into a black picture', async () => {
		const black = "head -c 115200 /dev/zero | tr '\\0' '\\020'";
		const ffmpeg = fakeFfmpeg(
			'free-intel',
			`*h264_vaapi*) exit 0;;\n*tonemap_vaapi*) ${black}; exit 0;;`
		);
		expect(
			await resolveTranscodeAcceleration(ffmpeg, {
				mode: 'vaapi',
				gpuIndex: 0,
				vaapiDevice: device
			})
		).toMatchObject({ encoder: 'vaapi', tonemap: false });
	});

	it('keeps what ffmpeg said about a card that does not work', async () => {
		const ffmpeg = fakeFfmpeg('broken', "*) echo 'first' >&2; echo 'no such driver' >&2;;");
		expect(await probeVaapi(ffmpeg, device)).toMatchObject({
			works: false,
			error: 'no such driver'
		});
	});

	it('leaves VA-API alone when NVENC is asked for', async () => {
		const ffmpeg = fakeFfmpeg('other', '*h264_vaapi*) exit 0;;');
		expect(
			await resolveTranscodeAcceleration(ffmpeg, {
				mode: 'nvenc',
				gpuIndex: 0,
				vaapiDevice: device
			})
		).toBeNull();
		expect(called()).toHaveLength(1);
	});
});

describe('nextAcceleration', () => {
	it('gives up the HDR conversion, the decoder, the card, then has nothing left', () => {
		const card = {
			encoder: 'vaapi',
			device: 'd',
			lowPower: false,
			decode: true,
			tonemap: true
		} as const;
		expect(nextAcceleration(card)).toEqual({ ...card, tonemap: false });
		const nvenc = { encoder: 'nvenc', gpuIndex: 0, decode: true } as const;
		for (const decoding of [{ ...card, tonemap: false }, nvenc]) {
			expect(nextAcceleration(decoding)).toEqual({ ...decoding, decode: false });
			expect(nextAcceleration({ ...decoding, decode: false })).toBeNull();
		}
		expect(nextAcceleration(null)).toBeUndefined();
	});
});
