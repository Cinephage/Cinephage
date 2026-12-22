import { describe, it, expect } from 'vitest';
import {
	equalSegmentDurations,
	frameAlignedSegmentDurations,
	keyframeSegmentDurations,
	renderMasterPlaylist,
	renderVodPlaylist,
	segmentDurationSecFor
} from './vod-playlist.js';

describe('segmentDurationSecFor', () => {
	it('shortens remux segments so a heavy file still fits in a browser buffer', () => {
		expect(segmentDurationSecFor('remux')).toBe(6);
		expect(segmentDurationSecFor('remux', 20_000_000)).toBe(6);
		expect(segmentDurationSecFor('remux', 45_000_000)).toBe(4);
		expect(segmentDurationSecFor('remux', 80_000_000)).toBe(2);
		expect(segmentDurationSecFor('remux', 150_000_000)).toBe(2);
		expect(segmentDurationSecFor('transcode', 80_000_000)).toBe(3);
	});
});

describe('frameAlignedSegmentDurations', () => {
	it('splits whole frames into exact GOP segments and a partial tail', () => {
		const rounded = (values: number[]) => values.map((value) => Number(value.toFixed(6)));
		expect(rounded(frameAlignedSegmentDurations(144, 72, 24000 / 1001))).toEqual([3.003, 3.003]);
		expect(rounded(frameAlignedSegmentDurations(145, 72, 24000 / 1001))).toEqual([
			3.003,
			3.003,
			Number((1 / (24000 / 1001)).toFixed(6))
		]);
		expect(frameAlignedSegmentDurations(263, 72, 24000 / 1001)).toHaveLength(4);
		expect(frameAlignedSegmentDurations(0, 72, 24)).toEqual([]);
	});
});

describe('equalSegmentDurations', () => {
	it('fills fixed segments with the remainder last', () => {
		expect(equalSegmentDurations(12, 6)).toEqual([6, 6]);
		expect(equalSegmentDurations(15, 6)).toEqual([6, 6, 3]);
		expect(equalSegmentDurations(0, 6)).toEqual([]);
	});
});

describe('keyframeSegmentDurations', () => {
	// Measured from Inception (2010): ffmpeg copy-mode playlist durations.
	const inceptionKeyframes = [
		0, 3.212, 7.633, 16.141, 19.728, 30.155, 40.415, 48.882, 51.718, 53.762, 58.225, 60.602
	];

	it('matches ffmpeg hls muxer cut decisions on a measured keyframe list', () => {
		const durations = keyframeSegmentDurations(inceptionKeyframes, 65, 0, 6);
		expect(durations).not.toBeNull();
		const heads = durations!.slice(0, 6).map((value) => Number(value.toFixed(3)));
		expect(heads).toEqual([7.633, 8.508, 3.587, 10.427, 10.26, 8.467]);
		// Tail from the last cut (60.602) to runtime 65.
		expect(durations![durations!.length - 1]).toBeCloseTo(4.398, 3);
		expect(durations!.reduce((a, b) => a + b, 0)).toBeCloseTo(65, 3);
	});

	it('starts from the keyframe at/near the session start and drops earlier ones', () => {
		const durations = keyframeSegmentDurations(inceptionKeyframes, 65, 16.141, 6)!;
		// From a new start the cut grid resets: desired 6 → cut at rel 14.014
		// (keyframe 19.728 is rel 3.587 < 6), desired 12 → rel 24.274, …
		expect(Number(durations[0].toFixed(3))).toBe(14.014);
		expect(Number(durations[1].toFixed(3))).toBe(10.26);
		expect(durations.reduce((a, b) => a + b, 0)).toBeCloseTo(65 - 16.141, 3);
	});

	it('returns null when no keyframe is near the requested start or input is unusable', () => {
		expect(keyframeSegmentDurations([], 100, 0, 6)).toBeNull();
		expect(keyframeSegmentDurations(inceptionKeyframes, 65, 40.415, 6)).not.toBeNull();
		expect(keyframeSegmentDurations([0, 10, 20], 100, 40, 6)).toBeNull();
		expect(keyframeSegmentDurations([0, 10, 20], 100, 0, 0)).toBeNull();
	});
});

describe('renderVodPlaylist', () => {
	it('writes a VOD fMP4 playlist with init map, EXTINFs and ENDLIST', () => {
		const text = renderVodPlaylist([6, 6, 2.5])!;
		expect(text).toBe(
			[
				'#EXTM3U',
				'#EXT-X-PLAYLIST-TYPE:VOD',
				'#EXT-X-VERSION:7',
				'#EXT-X-TARGETDURATION:6',
				'#EXT-X-MEDIA-SEQUENCE:0',
				'#EXT-X-MAP:URI="init.mp4"',
				'#EXTINF:6.000000,',
				'seg_00000.m4s',
				'#EXTINF:6.000000,',
				'seg_00001.m4s',
				'#EXTINF:2.500000,',
				'seg_00002.m4s',
				'#EXT-X-ENDLIST',
				''
			].join('\n')
		);
	});

	it('rounds TARGETDURATION up and rejects empty input', () => {
		expect(renderVodPlaylist([3.003])).toContain('#EXT-X-TARGETDURATION:4');
		expect(renderVodPlaylist([])).toBeNull();
		expect(renderVodPlaylist([0, -1])).toBeNull();
	});
});

describe('ladder playlists', () => {
	it('names variant init/segment files per rendition', () => {
		const low = renderVodPlaylist([3, 3], { initName: 'init_low.mp4', segmentPrefix: 'seg_low_' })!;
		expect(low).toContain('#EXT-X-MAP:URI="init_low.mp4"');
		expect(low).toContain('seg_low_00000.m4s');
		expect(low).toContain('seg_low_00001.m4s');
		expect(low).toContain('#EXT-X-ENDLIST');
	});

	it('renders a master playlist with bandwidth and resolution attributes', () => {
		const master = renderMasterPlaylist([
			{ uri: 'main.m3u8', bandwidth: 8_000_000, width: 1920, height: 1080 },
			{ uri: 'low.m3u8', bandwidth: 2_500_000, width: 1280, height: 720 }
		])!;
		expect(master).toBe(
			[
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-INDEPENDENT-SEGMENTS',
				'#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080',
				'main.m3u8',
				'#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
				'low.m3u8',
				''
			].join('\n')
		);
		expect(renderMasterPlaylist([])).toBeNull();
	});
});
