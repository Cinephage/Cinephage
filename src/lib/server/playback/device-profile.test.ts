import { describe, it, expect } from 'vitest';
import {
	BUILT_IN_PROFILES,
	deviceProfileSchema,
	getBuiltInProfile,
	listBuiltInProfiles,
	resolveProfile
} from './device-profile.js';

describe('deviceProfileSchema', () => {
	it('accepts an empty profile and fills list defaults', () => {
		const parsed = deviceProfileSchema.parse({});
		expect(parsed.directPlay).toEqual([]);
		expect(parsed.transcode).toEqual([]);
		expect(parsed.video).toEqual([]);
		expect(parsed.audio).toEqual([]);
		expect(parsed.subtitles).toEqual([]);
	});

	it('rejects a malformed maxResolution', () => {
		const result = deviceProfileSchema.safeParse({
			video: [{ codec: 'h264', maxResolution: '1080p' }]
		});
		expect(result.success).toBe(false);
	});

	it('rejects an unknown subtitle delivery method', () => {
		const result = deviceProfileSchema.safeParse({
			subtitles: [{ format: 'vtt', method: 'sometimes' }]
		});
		expect(result.success).toBe(false);
	});
});

describe('resolveProfile', () => {
	it('canonicalizes comma lists, aliases and limits', () => {
		const resolved = resolveProfile(
			deviceProfileSchema.parse({
				maxStreamingBitrate: 8_000_000,
				directPlay: [
					{
						type: 'video',
						container: 'mp4,m4v,hls',
						videoCodec: 'avc,h265',
						audioCodec: 'aac,ac-3,dd+'
					}
				],
				transcode: [
					{
						type: 'video',
						protocol: 'hls',
						container: 'mp4',
						videoCodec: 'h264,hevc',
						audioCodec: 'aac',
						maxAudioChannels: 2
					}
				],
				video: [
					{
						codec: 'hevc',
						maxBitDepth: 10,
						maxResolution: '1920x1080',
						hdr: ['HDR10', 'HLG'],
						maxFramerate: 30
					}
				],
				audio: [{ codec: 'ac3', maxChannels: 6 }],
				subtitles: [
					{ format: 'vtt', method: 'external' },
					{ format: 'srt', method: 'external' }
				]
			})
		);

		expect(resolved.directPlay[0]).toEqual({
			type: 'video',
			containers: ['mp4'],
			videoCodecs: ['h264', 'hevc'],
			audioCodecs: ['aac', 'ac3', 'eac3']
		});
		expect(resolved.videoLimits.hevc).toEqual({
			maxBitDepth: 10,
			hdr: ['hdr10', 'hlg'],
			maxWidth: 1920,
			maxHeight: 1080,
			maxFramerate: 30
		});
		expect(resolved.videoLimits.h264).toBeUndefined();
		expect(resolved.decodeVideoCodecs.has('hevc')).toBe(true);
		expect(resolved.decodeVideoCodecs.has('h264')).toBe(true);
		expect(resolved.decodeAudioCodecs.has('ac3')).toBe(true);
		expect(resolved.audioLimits.ac3).toEqual({ maxChannels: 6 });
		expect(resolved.transcodeVideo).toEqual({
			videoCodec: 'h264',
			audioCodec: 'aac',
			maxAudioChannels: 2,
			segmentLength: undefined
		});
		expect(resolved.subtitles).toEqual([
			{ format: 'webvtt', method: 'external' },
			{ format: 'subrip', method: 'external' }
		]);
	});

	it('defaults video max bit depth to 8 when a codec declares no limit', () => {
		const resolved = resolveProfile(deviceProfileSchema.parse({ video: [{ codec: 'h264' }] }));
		expect(resolved.videoLimits.h264.maxBitDepth).toBe(8);
	});

	it('ignores a video transcode profile that names no output codec', () => {
		const resolved = resolveProfile(
			deviceProfileSchema.parse({
				transcode: [{ type: 'video', protocol: 'hls', container: 'mp4', audioCodec: 'aac' }]
			})
		);
		expect(resolved.transcodeVideo).toBeUndefined();
	});
});

describe('built-in profiles', () => {
	it('ships web, webos and android and validates each', () => {
		expect(Object.keys(BUILT_IN_PROFILES).sort()).toEqual(['android', 'web', 'webos']);
		expect(listBuiltInProfiles().map((profile) => profile.id)).toEqual(['web', 'webos', 'android']);
		for (const profile of Object.values(BUILT_IN_PROFILES)) {
			expect(deviceProfileSchema.safeParse(profile).success).toBe(true);
			const hasHlsVideo = (profile.transcode ?? []).some(
				(entry) => entry.type === 'video' && entry.protocol === 'hls'
			);
			expect(hasHlsVideo).toBe(true);
		}
		expect(getBuiltInProfile('nope')).toBeUndefined();
		expect(getBuiltInProfile('constructor')).toBeUndefined();
		expect(getBuiltInProfile('__proto__')).toBeUndefined();
		expect(getBuiltInProfile('toString')).toBeUndefined();
		expect(getBuiltInProfile('web')?.name).toBe('Web browser (Chrome)');
	});
});
