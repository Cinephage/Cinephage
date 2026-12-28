import { describe, it, expect } from 'vitest';
import {
	buildFfmpegArgs,
	buildSubtitleExtractArgs,
	INIT_SEGMENT_NAME,
	isSegmentFileName,
	parseSubtitleSidecarFileName,
	PLAYLIST_NAME,
	subtitleSidecarFileName
} from './recipe.js';
import type { PlaybackDecision } from '#lib/types/playback.js';

function decision(overrides: Partial<PlaybackDecision>): PlaybackDecision {
	return {
		method: 'remux',
		reasons: [],
		video: { action: 'copy', sourceCodec: 'h264', hdrToSdr: false, scale: null },
		audio: { trackIndex: 1, action: 'copy', sourceCodec: 'aac', channels: 2 },
		subtitle: { trackIndex: null, delivery: 'none' },
		...overrides
	};
}

const baseInput = {
	sourcePath: '/movies/Film.mkv',
	startSec: 0,
	workDir: '/data/transcode/pb_1',
	streams: { videoIndex: 0, audioIndex: 1, burnInSubtitleIndex: null }
};

describe('buildFfmpegArgs remux', () => {
	it('builds the copy-video copy-audio fMP4 HLS command', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: decision({ method: 'remux', reasons: ['container-unsupported'] })
		});
		expect(args).toEqual([
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'warning',
			'-y',
			'-i',
			'/movies/Film.mkv',
			'-map',
			'0:0',
			'-map',
			'0:1',
			'-sn',
			'-c:v',
			'copy',
			'-c:a',
			'copy',
			'-f',
			'hls',
			'-hls_time',
			'6',
			'-hls_segment_type',
			'fmp4',
			'-hls_playlist_type',
			'event',
			'-hls_list_size',
			'0',
			'-hls_fmp4_init_filename',
			'init.mp4',
			'-hls_segment_filename',
			'/data/transcode/pb_1/seg_%05d.m4s',
			'/data/transcode/pb_1/main.m3u8'
		]);
	});

	it('seeks with input -ss and transcodes audio to stereo AAC inside a remux', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			startSec: 12.5,
			decision: decision({
				method: 'remux',
				reasons: ['container-unsupported', 'audio-codec-unsupported'],
				audio: {
					trackIndex: 1,
					action: 'transcode',
					sourceCodec: 'ac3',
					targetCodec: 'aac',
					channels: 6,
					targetChannels: 2
				}
			})
		});
		const ssIndex = args.indexOf('-ss');
		const inputIndex = args.indexOf('-i');
		expect(ssIndex).toBeGreaterThan(-1);
		expect(args[ssIndex + 1]).toBe('12.500');
		expect(ssIndex).toBeLessThan(inputIndex);
		expect(args).toContain('copy');
		expect(args.slice(args.indexOf('-c:a'), args.indexOf('-c:a') + 6)).toEqual([
			'-c:a',
			'aac',
			'-ac',
			'2',
			'-b:a',
			'192k'
		]);
		// Silence up to the first sound, so a late track keeps its place.
		expect(args[args.indexOf('-af') + 1]).toBe('aresample=async=1:first_pts=0');
	});

	it('keeps Dolby Vision signalled', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: decision({
				method: 'remux',
				video: {
					action: 'copy',
					sourceCodec: 'hevc',
					hdrToSdr: false,
					dolbyVision: true,
					scale: null
				}
			})
		});
		const tag = args.indexOf('-tag:v');
		expect(args.slice(tag, tag + 4)).toEqual(['-tag:v', 'dvh1', '-strict', 'unofficial']);
	});

	it('tags copied HEVC as hvc1 for fMP4 HLS and leaves H.264 untagged', () => {
		const hevc = buildFfmpegArgs({
			...baseInput,
			decision: decision({
				method: 'remux',
				video: { action: 'copy', sourceCodec: 'hevc', hdrToSdr: false, scale: null }
			})
		});
		expect(hevc.slice(hevc.indexOf('-tag:v'), hevc.indexOf('-tag:v') + 2)).toEqual([
			'-tag:v',
			'hvc1'
		]);
		const h264 = buildFfmpegArgs({
			...baseInput,
			decision: decision({ method: 'remux' })
		});
		expect(h264).not.toContain('-tag:v');
	});

	it('omits audio flags entirely when the decision selects no audio track', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			streams: { videoIndex: 0, audioIndex: null, burnInSubtitleIndex: null },
			decision: decision({
				audio: { trackIndex: null, action: 'copy', channels: undefined }
			})
		});
		expect(args).toContain('-an');
		expect(args).not.toContain('-c:a');
		expect(args.filter((arg) => arg === '0:1')).toHaveLength(0);
	});
});

describe('buildFfmpegArgs transcode', () => {
	const transcodeDecision = decision({
		method: 'transcode',
		reasons: ['video-codec-unsupported'],
		video: {
			action: 'transcode',
			sourceCodec: 'hevc',
			targetCodec: 'h264',
			hdrToSdr: false,
			scale: { width: 1280, height: 720 },
			maxBitrate: 8_000_000
		},
		audio: {
			trackIndex: 1,
			action: 'transcode',
			sourceCodec: 'ac3',
			targetCodec: 'aac',
			channels: 6,
			targetChannels: 2
		}
	});

	it('builds the x264 HLS command with scale, cap, threads, fixed GOP and 3 s segments', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: transcodeDecision,
			threads: 3,
			fps: 24
		});
		expect(args).toContain('-vf');
		expect(args[args.indexOf('-vf') + 1]).toBe('scale=1280:720');
		const enc = args.slice(args.indexOf('-c:v'), args.indexOf('-c:v') + 16);
		expect(enc).toEqual([
			'-c:v',
			'libx264',
			'-preset',
			'veryfast',
			'-crf',
			'21',
			'-profile:v',
			'high',
			'-pix_fmt',
			'yuv420p',
			'-g',
			'72',
			'-keyint_min',
			'72',
			'-sc_threshold',
			'0'
		]);
		expect(args).toContain('-maxrate');
		expect(args[args.indexOf('-maxrate') + 1]).toBe('8000000');
		expect(args[args.indexOf('-bufsize') + 1]).toBe('16000000');
		expect(args[args.indexOf('-threads') + 1]).toBe('3');
		expect(args[args.indexOf('-hls_time') + 1]).toBe('3');
		expect(args).toContain('aac');
	});

	it('adds the zscale tone-map chain for HDR to SDR', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: {
				...transcodeDecision,
				video: {
					action: 'transcode',
					sourceCodec: 'hevc',
					targetCodec: 'h264',
					hdrToSdr: true,
					scale: null
				}
			}
		});
		const vf = args[args.indexOf('-vf') + 1];
		expect(vf).toMatch(/^zscale=t=linear/);
		expect(vf).toContain('tonemap=hable');
		expect(vf).toMatch(/format=yuv420p$/);
	});

	it('burns the chosen subtitle stream in through filter_complex overlay', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			streams: { videoIndex: 0, audioIndex: 1, burnInSubtitleIndex: 4 },
			decision: {
				...transcodeDecision,
				subtitle: { trackIndex: 4, delivery: 'burn-in', codec: 'hdmv_pgs_subtitle' }
			}
		});
		const fcIndex = args.indexOf('-filter_complex');
		expect(fcIndex).toBeGreaterThan(-1);
		expect(args[fcIndex + 1]).toBe(
			'[0:0]scale=1280:720[v0];[v0][0:4]overlay=format=auto,format=yuv420p[v]'
		);
		expect(args.slice(fcIndex + 2, fcIndex + 4)).toEqual(['-map', '[v]']);
		expect(args).not.toContain('-vf');
		// The video stream is mapped through the filter graph, not twice.
		const videoMaps = args.filter((arg) => arg === '0:0');
		expect(videoMaps).toHaveLength(0);
	});

	it('chains scale, tone map and overlay in that order when all three apply', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			streams: { videoIndex: 2, audioIndex: 1, burnInSubtitleIndex: 7 },
			decision: {
				...transcodeDecision,
				video: {
					action: 'transcode',
					sourceCodec: 'hevc',
					targetCodec: 'h264',
					hdrToSdr: true,
					scale: { width: 1920, height: 1080 }
				},
				subtitle: { trackIndex: 7, delivery: 'burn-in', codec: 'subrip' }
			}
		});
		const filter = args[args.indexOf('-filter_complex') + 1];
		expect(filter.startsWith('[0:2]scale=1920:1080,zscale=t=linear')).toBe(true);
		expect(filter.endsWith('[v0];[v0][0:7]overlay=format=auto,format=yuv420p[v]')).toBe(true);
	});

	it('throws for direct-play decisions', () => {
		expect(() =>
			buildFfmpegArgs({
				...baseInput,
				decision: decision({ method: 'direct', reasons: [] })
			})
		).toThrow(/Direct play/);
	});
});

describe('subtitle extraction args and names', () => {
	it('builds the WebVTT conversion command for one stream index', () => {
		expect(
			buildSubtitleExtractArgs('/movies/Film.mkv', [
				{ streamIndex: 3, outPath: '/tmp/sub.vtt' },
				{ streamIndex: 4, outPath: '/tmp/sub4.vtt' }
			])
		).toEqual([
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			'-i',
			'/movies/Film.mkv',
			'-map',
			'0:3',
			'-c:s',
			'webvtt',
			'-f',
			'webvtt',
			'/tmp/sub.vtt',
			'-map',
			'0:4',
			'-c:s',
			'webvtt',
			'-f',
			'webvtt',
			'/tmp/sub4.vtt'
		]);
	});

	it('names and parses session files', () => {
		expect(PLAYLIST_NAME).toBe('main.m3u8');
		expect(INIT_SEGMENT_NAME).toBe('init.mp4');
		expect(isSegmentFileName('seg_00000.m4s')).toBe(true);
		expect(isSegmentFileName('seg_12.m4s')).toBe(false);
		expect(isSegmentFileName('sub_2.vtt')).toBe(false);
		expect(subtitleSidecarFileName(3)).toBe('sub_3.vtt');
		expect(parseSubtitleSidecarFileName('sub_3.vtt')).toBe(3);
		expect(parseSubtitleSidecarFileName('sub_x.vtt')).toBeNull();
	});
});

describe('buildFfmpegArgs NVENC acceleration', () => {
	it('uses h264_nvenc with the configured GPU, CQ rate control and strict GOP', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: decision({
				method: 'transcode',
				reasons: ['video-codec-unsupported'],
				video: {
					action: 'transcode',
					sourceCodec: 'hevc',
					targetCodec: 'h264',
					hdrToSdr: false,
					scale: null
				}
			}),
			fps: 24,
			threads: 4,
			acceleration: { encoder: 'nvenc', gpuIndex: 1, decode: false }
		});
		expect(args[args.indexOf('-c:v') + 1]).toBe('h264_nvenc');
		expect(args[args.indexOf('-gpu') + 1]).toBe('1');
		expect(args[args.indexOf('-g') + 1]).toBe('72');
		expect(args).toContain('-forced-idr');
		expect(args).toContain('-strict_gop');
		expect(args).not.toContain('libx264');
		expect(args).not.toContain('-threads');
	});

	it('still applies the bitrate cap to NVENC output', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: decision({
				method: 'transcode',
				reasons: ['video-codec-unsupported'],
				video: {
					action: 'transcode',
					sourceCodec: 'hevc',
					targetCodec: 'h264',
					hdrToSdr: false,
					scale: null,
					maxBitrate: 2_000_000
				}
			}),
			fps: 24,
			acceleration: { encoder: 'nvenc', gpuIndex: 1, decode: false }
		});
		expect(args[args.indexOf('-maxrate') + 1]).toBe('2000000');
		expect(args[args.indexOf('-bufsize') + 1]).toBe('4000000');
	});
});

describe('buildFfmpegArgs quality', () => {
	const args = (overrides: Partial<Parameters<typeof buildFfmpegArgs>[0]>) =>
		buildFfmpegArgs({
			...baseInput,
			decision: decision({
				method: 'transcode',
				video: {
					action: 'transcode',
					sourceCodec: 'hevc',
					targetCodec: 'h264',
					hdrToSdr: false,
					scale: { width: 1920, height: 1080 }
				}
			}),
			...overrides
		});
	const after = (list: string[], flag: string) => list[list.indexOf(flag) + 1];

	it('sets the preset and the quality of each encoder', () => {
		expect(after(args({}), '-crf')).toBe('21');
		expect(after(args({ quality: 'low' }), '-preset')).toBe('superfast');
		expect(after(args({ quality: 'high' }), '-crf')).toBe('18');
		const nvenc = { encoder: 'nvenc', gpuIndex: 0, decode: false } as const;
		expect(after(args({ quality: 'high', acceleration: nvenc }), '-cq')).toBe('18');
		const vaapi = {
			encoder: 'vaapi',
			device: '/dev/dri/renderD128',
			lowPower: false,
			bFrames: false,
			decode: true,
			tonemap: false
		} as const;
		const bitrates = (['low', 'balanced', 'high'] as const).map((quality) =>
			Number(after(args({ quality, acceleration: vaapi }), '-b:v'))
		);
		expect(bitrates).toEqual([...bitrates].sort((a, b) => a - b));
		expect(new Set(bitrates).size).toBe(3);
	});

	it('decodes on an NVIDIA card before the file is opened', () => {
		const list = args({ acceleration: { encoder: 'nvenc', gpuIndex: 2, decode: true } });
		expect(list.slice(list.indexOf('-hwaccel'), list.indexOf('-hwaccel') + 4)).toEqual([
			'-hwaccel',
			'cuda',
			'-hwaccel_device',
			'2'
		]);
		expect(list.indexOf('-hwaccel')).toBeLessThan(list.indexOf('-i'));
	});
});

describe('buildFfmpegArgs VA-API acceleration', () => {
	const acceleration = {
		encoder: 'vaapi',
		device: '/dev/dri/renderD129',
		lowPower: false,
		bFrames: false,
		decode: true,
		tonemap: false
	} as const;
	const video = {
		action: 'transcode',
		sourceCodec: 'hevc',
		targetCodec: 'h264',
		hdrToSdr: false,
		scale: { width: 1280, height: 720 }
	} as const;
	const transcode = (overrides: Partial<PlaybackDecision> = {}) =>
		decision({ method: 'transcode', reasons: ['video-codec-unsupported'], video, ...overrides });

	it('decodes, scales and encodes on the chosen card', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			startSec: 60,
			decision: transcode(),
			fps: 24,
			threads: 4,
			acceleration
		});
		const input = args.slice(0, args.indexOf('-i')).join(' ');
		expect(input).toContain('-init_hw_device vaapi=gpu:/dev/dri/renderD129 -filter_hw_device gpu');
		expect(input).toContain('-hwaccel vaapi -hwaccel_device gpu -hwaccel_output_format vaapi');
		expect(input).toContain('-ss 60.000');
		expect(args[args.indexOf('-vf') + 1]).toMatch(/,scale_vaapi=w=1280:h=720:format=nv12$/);
		expect(args[args.indexOf('-c:v') + 1]).toBe('h264_vaapi');
		expect(args[args.indexOf('-g') + 1]).toBe('72');
		expect(args[args.indexOf('-bf') + 1]).toBe('0');
		expect(args).not.toContain('-low_power');
		expect(args).not.toContain('-threads');
	});

	it('hands the pictures to Quick Sync at the end, with or without subtitles', () => {
		const quickSync = { ...acceleration, bFrames: true, qsv: true };
		const args = buildFfmpegArgs({
			...baseInput,
			decision: transcode(),
			fps: 24,
			acceleration: quickSync
		});
		expect(args[args.indexOf('-vf') + 1]).toMatch(
			/,scale_vaapi=w=1280:h=720:format=nv12,hwmap=derive_device=qsv,format=qsv$/
		);
		expect(args[args.indexOf('-c:v') + 1]).toBe('h264_qsv');
		expect(args).not.toContain('-rc_mode');
		expect(args).not.toContain('-b_depth');

		const burned = buildFfmpegArgs({
			...baseInput,
			streams: { ...baseInput.streams, burnInSubtitleIndex: 3 },
			decision: transcode({ subtitle: { delivery: 'burn-in' } as PlaybackDecision['subtitle'] }),
			acceleration: quickSync
		});
		const graph = burned[burned.indexOf('-filter_complex') + 1];
		expect(graph.match(/derive_device=qsv/g)).toHaveLength(1);
		expect(graph).toMatch(/hwupload,hwmap=derive_device=qsv,format=qsv\[v\]$/);
	});

	it('keeps to the bitrate cap', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: transcode({ video: { ...video, maxBitrate: 2_000_000 } }),
			fps: 24,
			acceleration: { ...acceleration, lowPower: true, bFrames: true }
		});
		expect(args[args.indexOf('-bf') + 1]).toBe('3');
		expect(args[args.indexOf('-b:v') + 1]).toBe('2000000');
		expect(args[args.indexOf('-maxrate') + 1]).toBe('2000000');
		expect(args[args.indexOf('-low_power') + 1]).toBe('1');
	});

	it('converts HDR on the card when its driver can, else on the processor', () => {
		const filters = (tonemap: boolean) => {
			const args = buildFfmpegArgs({
				...baseInput,
				decision: transcode({ video: { ...video, hdrToSdr: true } }),
				acceleration: { ...acceleration, tonemap }
			});
			return args[args.indexOf('-vf') + 1];
		};
		expect(filters(true)).toContain('tonemap_vaapi');
		expect(filters(true)).not.toContain('zscale');
		expect(filters(false)).toContain('hwdownload,format=p010le,zscale=t=linear');
		expect(filters(false)).toMatch(/format=nv12,hwupload$/);
	});

	it('draws burned-in subtitles on the processor and encodes on the card', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			streams: { videoIndex: 0, audioIndex: 1, burnInSubtitleIndex: 4 },
			decision: transcode({
				subtitle: { trackIndex: 4, delivery: 'burn-in', codec: 'dvd_subtitle' }
			}),
			acceleration
		});
		expect(args[args.indexOf('-filter_complex') + 1]).toMatch(
			/hwdownload,format=nv12\[v0\];\[v0\]\[0:4\]overlay=format=auto,format=nv12,hwupload\[v\]$/
		);
	});

	it('makes both sizes of the ladder from the decoded picture', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: transcode({ video: { ...video, scale: null } }),
			videoWidth: 3840,
			videoHeight: 2160,
			acceleration,
			ladder: true
		});
		const filters = args.flatMap((arg, i) => (args[i - 1] === '-vf' ? [arg] : []));
		expect(filters).toHaveLength(2);
		expect(filters[0]).toMatch(/,scale_vaapi=format=nv12$/);
		expect(filters[1]).toMatch(/,scale_vaapi=w=-2:h=720:format=nv12$/);
		const bitrates = args.flatMap((arg, i) => (args[i - 1] === '-b:v' ? [Number(arg)] : []));
		expect(bitrates).toEqual([39_813_120, 2_500_000]);
	});

	it('decodes on the processor when asked to', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: transcode(),
			acceleration: { ...acceleration, decode: false }
		});
		expect(args).not.toContain('-hwaccel');
		expect(args).toContain('h264_vaapi');
	});

	it('leaves a remux without the card', () => {
		const args = buildFfmpegArgs({ ...baseInput, decision: decision({}), acceleration });
		expect(args.join(' ')).not.toContain('vaapi');
	});
});

describe('buildFfmpegArgs adaptive ladder', () => {
	it('builds main + 720p outputs in one ffmpeg process', () => {
		const args = buildFfmpegArgs({
			...baseInput,
			decision: decision({
				method: 'transcode',
				reasons: ['video-codec-unsupported'],
				video: {
					action: 'transcode',
					sourceCodec: 'hevc',
					targetCodec: 'h264',
					hdrToSdr: false,
					scale: null
				}
			}),
			fps: 24,
			acceleration: { encoder: 'nvenc', gpuIndex: 1, decode: false },
			ladder: true
		});
		expect(args.filter((a) => a === '-hls_fmp4_init_filename')).toHaveLength(2);
		expect(args).toContain('init.mp4');
		expect(args).toContain('init_low.mp4');
		expect(args).toContain('/data/transcode/pb_1/seg_%05d.m4s');
		expect(args).toContain('/data/transcode/pb_1/seg_low_%05d.m4s');
		expect(args).toContain('/data/transcode/pb_1/main.m3u8');
		expect(args).toContain('/data/transcode/pb_1/low.m3u8');
		expect(args).toContain('scale=-2:720');
		expect(args.filter((a) => a === 'h264_nvenc')).toHaveLength(2);
	});
});
