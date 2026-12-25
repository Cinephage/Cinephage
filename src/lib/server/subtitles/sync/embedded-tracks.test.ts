import { describe, expect, it } from 'vitest';
import type { FFprobeOutput, FFprobeStream } from '#lib/server/library/ffprobe.js';
import {
	listEmbeddedSubtitleTracks,
	parseImagePacketSpans,
	rankReferenceTracks
} from './embedded-tracks.js';

function stream(
	index: number,
	codec: string,
	language: string,
	extra: { forced?: boolean; hi?: boolean; title?: string; type?: FFprobeStream['codec_type'] } = {}
): FFprobeStream {
	return {
		index,
		codec_name: codec,
		codec_type: extra.type ?? 'subtitle',
		disposition: {
			forced: extra.forced ? 1 : 0,
			hearing_impaired: extra.hi ? 1 : 0
		} as FFprobeStream['disposition'],
		tags: { language, title: extra.title }
	};
}

const probe = (streams: FFprobeStream[]) => ({ streams }) as unknown as FFprobeOutput;

describe('listEmbeddedSubtitleTracks', () => {
	it('keeps text and image subtitle tracks and reads their flags', () => {
		const tracks = listEmbeddedSubtitleTracks(
			probe([
				stream(0, 'hevc', '', { type: 'video' }),
				stream(1, 'truehd', 'eng', { type: 'audio' }),
				stream(2, 'subrip', 'fre', { title: 'Forced' }),
				stream(3, 'hdmv_pgs_subtitle', 'eng', { hi: true }),
				stream(4, 'ass', 'jpn'),
				stream(5, 'eia_608', 'eng')
			])
		);

		expect(tracks.map((t) => [t.index, t.kind, t.language, t.forced, t.hearingImpaired])).toEqual([
			[2, 'text', 'fr', true, false],
			[3, 'image', 'en', false, true],
			[4, 'text', 'ja', false, false]
		]);
	});
});

describe('rankReferenceTracks', () => {
	const tracks = listEmbeddedSubtitleTracks(
		probe([
			stream(3, 'subrip', 'fre', { forced: true }),
			stream(4, 'subrip', 'eng', { title: 'English [CC]' }),
			stream(5, 'hdmv_pgs_subtitle', 'eng'),
			stream(6, 'hdmv_pgs_subtitle', 'fre'),
			stream(7, 'subrip', 'eng', { title: 'Commentary' })
		])
	);

	it("prefers the subtitle's language, then a plain track over a hearing-impaired one", () => {
		expect(rankReferenceTracks(tracks, 'fr').map((t) => t.index)).toEqual([6, 5, 4]);
		expect(rankReferenceTracks(tracks, 'en').map((t) => t.index)).toEqual([5, 4, 6]);
	});

	it('never offers a forced or commentary track', () => {
		expect(rankReferenceTracks(tracks, null).map((t) => t.index)).toEqual([5, 6, 4]);
	});
});

describe('parseImagePacketSpans', () => {
	it('ends a PGS cue at the clear packet that follows it', () => {
		const csv = ['38.121,N/A,2810', '41.208,N/A,30', '42.543,N/A,3315', '45.900,N/A,30'].join('\n');

		expect(parseImagePacketSpans(csv)).toEqual([
			{ start: 38121, end: 41208 },
			{ start: 42543, end: 45900 }
		]);
	});

	it('uses the stored duration when the container has one', () => {
		expect(parseImagePacketSpans('10.000,2.500,4096\n20.000,1.000,4096')).toEqual([
			{ start: 10000, end: 12500 },
			{ start: 20000, end: 21000 }
		]);
	});

	it('bounds a cue that nothing closes', () => {
		expect(parseImagePacketSpans('5.000,N/A,4096\n60.000,N/A,4096')).toEqual([
			{ start: 5000, end: 15000 },
			{ start: 60000, end: 63000 }
		]);
	});
});
