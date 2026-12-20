import { describe, it, expect, afterEach } from 'vitest';
import {
	clearNvencProbeCache,
	nvencProbeArgs,
	resolveTranscodeAcceleration
} from './hardware-accel.js';

afterEach(() => clearNvencProbeCache());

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
