import { describe, expect, it } from 'vitest';
import { resolveSubtitleSegmentUrl } from './subtitle-playlist';

describe('resolveSubtitleSegmentUrl', () => {
	it('returns null for WebVTT and other non-playlist bodies', () => {
		expect(
			resolveSubtitleSegmentUrl('WEBVTT\n\n00:00.000 --> 00:01.000\nhi', 'https://s.example/a.vtt')
		).toBeNull();
		expect(resolveSubtitleSegmentUrl('', 'https://s.example/a.vtt')).toBeNull();
	});

	it('resolves a relative subtitle segment against the playlist URL', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-VERSION:3',
			'#EXT-X-TARGETDURATION:99999',
			'#EXTINF:99999.0,',
			'subs/en/subs-0000.vtt?token=abc',
			'#EXT-X-ENDLIST'
		].join('\n');
		expect(resolveSubtitleSegmentUrl(playlist, 'https://cdn.example/path/eng.m3u8')).toBe(
			'https://cdn.example/path/subs/en/subs-0000.vtt?token=abc'
		);
	});

	it('keeps an absolute segment URL verbatim', () => {
		const playlist = `#EXTM3U\n#EXTINF:10,\nhttps://sc-u11-01.vix-content.net/hls/3/8/subs-0000.vtt?token=x\n#EXT-X-ENDLIST`;
		expect(resolveSubtitleSegmentUrl(playlist, 'https://vixsrc.to/playlist/1?type=subtitle')).toBe(
			'https://sc-u11-01.vix-content.net/hls/3/8/subs-0000.vtt?token=x'
		);
	});
});
