import { describe, it, expect } from 'vitest';
import {
	buildStreamInventory,
	canonicalCodecFromDisplay,
	canonicalContainer,
	inventoryFromMediaInfo
} from './stream-inventory.js';
import type { FFprobeOutput, FFprobeStream } from './ffprobe.js';

type StreamSeed = Partial<FFprobeStream>;

function stream(overrides: StreamSeed): FFprobeStream {
	return {
		codec_name: 'unknown',
		...overrides
	} as FFprobeStream;
}

function output(
	streams: FFprobeStream[],
	format: Partial<FFprobeOutput['format']> = {}
): FFprobeOutput {
	return {
		streams,
		format: {
			filename: 'movie.mkv',
			nb_streams: streams.length,
			nb_programs: 0,
			format_name: 'matroska,webm',
			format_long_name: 'Matroska / WebM',
			duration: '3600.5',
			bit_rate: '9000000',
			probe_score: 100,
			...format
		}
	};
}

describe('buildStreamInventory', () => {
	it('keeps the Dolby Vision profile, which the HDR name does not tell', () => {
		const video = (dv_profile: number) =>
			buildStreamInventory(
				output([
					stream({
						index: 0,
						codec_type: 'video',
						codec_name: 'hevc',
						side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile }]
					})
				])
			).video;
		expect(video(7)).toMatchObject({ hdr: 'Dolby Vision HDR10', dolbyVisionProfile: 7 });
		expect(video(8)).toMatchObject({ hdr: 'Dolby Vision HDR10', dolbyVisionProfile: 8 });
	});

	it('keeps every audio and subtitle track with index, codec, language and dispositions', () => {
		const inv = buildStreamInventory(
			output(
				[
					stream({
						index: 0,
						codec_type: 'video',
						codec_name: 'hevc',
						profile: 'Main 10',
						level: 120,
						pix_fmt: 'yuv420p10le',
						width: 1920,
						height: 800,
						avg_frame_rate: '24000/1001',
						bit_rate: '6000000',
						color_primaries: 'bt2020',
						color_transfer: 'smpte2084',
						side_data_list: [{ side_data_type: 'Mastering display metadata' }]
					}),
					stream({
						index: 1,
						codec_type: 'audio',
						codec_name: 'eac3',
						channels: 6,
						channel_layout: '5.1(side)',
						sample_rate: '48000',
						bit_rate: '640000',
						disposition: { default: 1 } as FFprobeStream['disposition'],
						tags: { language: 'eng', title: 'English 5.1' }
					}),
					stream({
						index: 2,
						codec_type: 'audio',
						codec_name: 'aac',
						channels: 2,
						disposition: { default: 0 } as FFprobeStream['disposition'],
						tags: { language: 'jpn' }
					}),
					stream({
						index: 3,
						codec_type: 'subtitle',
						codec_name: 'subrip',
						disposition: { default: 1 } as FFprobeStream['disposition'],
						tags: { language: 'eng' }
					}),
					stream({
						index: 4,
						codec_type: 'subtitle',
						codec_name: 'hdmv_pgs_subtitle',
						disposition: { forced: 1 } as FFprobeStream['disposition'],
						tags: { language: 'eng' }
					})
				],
				{ bit_rate: '9500000' }
			),
			'/movies/Film.mkv'
		);

		expect(inv.container).toBe('mkv');
		expect(inv.durationSec).toBe(3600.5);
		expect(inv.bitrate).toBe(9500000);
		expect(inv.approximate).toBeUndefined();
		expect(inv.video).toEqual({
			index: 0,
			codec: 'hevc',
			profile: 'Main 10',
			level: 120,
			bitDepth: 10,
			width: 1920,
			height: 800,
			fps: 23.98,
			bitrate: 6000000,
			pixFmt: 'yuv420p10le',
			hdr: 'HDR10',
			colorTransfer: 'smpte2084',
			colorPrimaries: 'bt2020'
		});
		expect(inv.audio).toHaveLength(2);
		expect(inv.audio[0]).toMatchObject({
			index: 1,
			codec: 'eac3',
			channels: 6,
			channelLayout: '5.1(side)',
			sampleRate: 48000,
			bitrate: 640000,
			language: 'eng',
			title: 'English 5.1',
			default: true,
			forced: false
		});
		expect(inv.audio[1]).toMatchObject({
			index: 2,
			codec: 'aac',
			channels: 2,
			language: 'jpn',
			default: false
		});
		expect(inv.subtitle).toEqual([
			{
				index: 3,
				codec: 'subrip',
				language: 'eng',
				title: undefined,
				default: true,
				forced: false
			},
			{
				index: 4,
				codec: 'hdmv_pgs_subtitle',
				language: 'eng',
				title: undefined,
				default: false,
				forced: true
			}
		]);
	});

	it('skips cover art attached_pic streams when picking the primary video stream', () => {
		const inv = buildStreamInventory(
			output([
				stream({
					index: 0,
					codec_type: 'video',
					codec_name: 'mjpeg',
					disposition: { attached_pic: 1 } as FFprobeStream['disposition']
				}),
				stream({
					index: 1,
					codec_type: 'video',
					codec_name: 'av1',
					pix_fmt: 'yuv420p',
					width: 1920,
					height: 800
				})
			]),
			'/movies/Film.mkv'
		);

		expect(inv.video?.index).toBe(1);
		expect(inv.video?.codec).toBe('av1');
		expect(inv.video?.bitDepth).toBe(8);
	});

	it('canonicalizes containers from the extension before ffprobe format_name', () => {
		expect(canonicalContainer('matroska,webm', '/movies/clip.webm')).toBe('webm');
		expect(canonicalContainer('matroska,webm', '/movies/Film.MKV')).toBe('mkv');
		expect(canonicalContainer('mov,mp4,m4a,3gp,3g2,mj2', '/movies/Film.m4v')).toBe('mp4');
		expect(canonicalContainer('mpegts', '/tv/show.ts')).toBe('ts');
		expect(canonicalContainer('mov,mp4,m4a,3gp,3g2,mj2')).toBe('mp4');
		expect(canonicalContainer('matroska,webm')).toBe('mkv');
		expect(canonicalContainer('avi', '/movies/old.avi')).toBe('avi');
		expect(canonicalContainer('flv', '/movies/weird.flv')).toBe('other');
	});
});

describe('inventoryFromMediaInfo', () => {
	it('returns the persisted inventory unchanged when present', () => {
		const streams = {
			container: 'mkv' as const,
			video: { index: 0, codec: 'hevc' },
			audio: [],
			subtitle: []
		};
		expect(inventoryFromMediaInfo({ streams })).toBe(streams);
	});

	it('builds an approximate inventory from a legacy summary', () => {
		const inv = inventoryFromMediaInfo({
			containerFormat: 'matroska,webm',
			videoCodec: 'HEVC',
			videoProfile: 'Main 10',
			videoBitDepth: 10,
			width: 1280,
			height: 720,
			fps: 24,
			runtime: 5400,
			audioCodec: 'DD+',
			audioChannels: 6,
			audioLanguages: ['eng']
		});

		expect(inv.approximate).toBe(true);
		expect(inv.container).toBe('mkv');
		expect(inv.video).toMatchObject({
			index: 0,
			codec: 'hevc',
			profile: 'Main 10',
			bitDepth: 10,
			width: 1280,
			height: 720,
			fps: 24
		});
		expect(inv.audio).toEqual([
			{
				index: 0,
				codec: 'eac3',
				channels: 6,
				language: 'eng',
				default: true,
				forced: false
			}
		]);
		expect(inv.subtitle).toEqual([]);
	});

	it('maps stored display codec names back to canonical codec ids', () => {
		expect(canonicalCodecFromDisplay('H.264')).toBe('h264');
		expect(canonicalCodecFromDisplay('HEVC')).toBe('hevc');
		expect(canonicalCodecFromDisplay('HEVC (Dolby Vision)')).toBe('hevc');
		expect(canonicalCodecFromDisplay('AV1')).toBe('av1');
		expect(canonicalCodecFromDisplay('DD')).toBe('ac3');
		expect(canonicalCodecFromDisplay('DD+')).toBe('eac3');
		expect(canonicalCodecFromDisplay('E-AC3')).toBe('eac3');
		expect(canonicalCodecFromDisplay('AC3')).toBe('ac3');
		expect(canonicalCodecFromDisplay('DTS-HD')).toBe('dts');
	});
});
