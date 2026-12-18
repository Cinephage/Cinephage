import { describe, expect, it } from 'vitest';
import type { PlaybackSession, SessionResourceKind } from '../types';
import { pickDefaultSubtitleIndex, rewriteSessionPlaylist } from './playlist-rewriter';

function createMockSession(): PlaybackSession {
	return {
		token: 'test-token',
		mediaType: 'movie',
		tmdbId: 550,
		entryUrl: 'https://cdn.example.com/master.m3u8',
		sourceType: 'hls',
		requestHeaders: {},
		subtitles: [],
		createdAt: Date.now(),
		expiresAt: Date.now() + 30 * 60 * 1000,
		lastAccessedAt: Date.now(),
		attempts: [],
		resourceIdsByKey: {},
		resources: {}
	};
}

const registered: Array<{ url: string; kind: SessionResourceKind; extension: string }> = [];

function registerResource(url: string, kind: SessionResourceKind, extension: string): string {
	const id = `res-${registered.length}`;
	registered.push({ url, kind, extension });
	return id;
}

function rewrite(playlist: string, playlistUrl = 'https://cdn.example.com/master.m3u8'): string {
	registered.length = 0;
	return rewriteSessionPlaylist({
		playlist,
		playlistUrl,
		baseUrl: 'http://192.168.1.1:3000',
		session: createMockSession(),
		registerResource,
		injectSubtitles: false
	});
}

describe('rewriteSessionPlaylist', () => {
	it('does not turn a growing media playlist into a finite VOD', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-TARGETDURATION:10',
			'#EXT-X-MEDIA-SEQUENCE:42',
			'#EXTINF:10.0,',
			'segment42.ts'
		].join('\n');

		const result = rewrite(playlist);

		expect(result).not.toContain('#EXT-X-PLAYLIST-TYPE:VOD');
		expect(result).not.toContain('#EXT-X-ENDLIST');
	});

	it('rewrites basic master playlist with variant streams', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-VERSION:6',
			'#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360',
			'https://cdn.example.com/360p.m3u8',
			'#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
			'https://cdn.example.com/1080p.m3u8'
		].join('\n');

		const result = rewrite(playlist);

		expect(result).toContain('/playlist/res-0.m3u8');
		expect(result).toContain('/playlist/res-1.m3u8');
		expect(result).not.toContain('cdn.example.com');
		expect(registered[0]).toEqual({
			url: 'https://cdn.example.com/360p.m3u8',
			kind: 'playlist',
			extension: 'm3u8'
		});
		expect(registered[1]).toEqual({
			url: 'https://cdn.example.com/1080p.m3u8',
			kind: 'playlist',
			extension: 'm3u8'
		});
	});

	it('rewrites media playlist with EXTINF and .ts segments', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-VERSION:3',
			'#EXT-X-TARGETDURATION:10',
			'#EXTINF:10.0,',
			'https://cdn.example.com/seg0.ts',
			'#EXTINF:10.0,',
			'https://cdn.example.com/seg1.ts'
		].join('\n');

		const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

		expect(result).toContain('/segment/res-0.ts');
		expect(result).toContain('/segment/res-1.ts');
		expect(registered[0].kind).toBe('segment');
		expect(registered[1].kind).toBe('segment');
	});

	it('rewrites #EXT-X-KEY: URI as asset (binary encryption key)', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-VERSION:3',
			'#EXT-X-TARGETDURATION:10',
			'#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key.bin"',
			'#EXTINF:10.0,',
			'https://cdn.example.com/seg0.ts'
		].join('\n');

		const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

		expect(result).toContain('/asset/res-0');
		expect(registered[0].kind).toBe('asset');
		expect(registered[0].url).toBe('https://cdn.example.com/key.bin');
	});

	it('rewrites #EXT-X-I-FRAME-STREAM-INF: URI as playlist', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-VERSION:6',
			'#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=800000,URI="https://cdn.example.com/iframes.m3u8"'
		].join('\n');

		const result = rewrite(playlist);

		expect(result).toContain('/playlist/res-0.m3u8');
		expect(registered[0].kind).toBe('playlist');
	});

	it('preserves explicit WebVTT segment extensions', () => {
		const result = rewrite(
			'#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\ncaptions.vtt\n#EXT-X-ENDLIST',
			'https://cdn.example.com/subtitles.m3u8'
		);

		expect(result).toContain('/segment/res-0.vtt');
		expect(registered[0]).toMatchObject({
			url: 'https://cdn.example.com/captions.vtt',
			kind: 'segment',
			extension: 'vtt'
		});
	});

	it('uses the inherited subtitle fallback only for extensionless segments', () => {
		registered.length = 0;
		const result = rewriteSessionPlaylist({
			playlist:
				'#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nsubtitle-segment\n#EXTINF:10.0,\nsubtitle-segment.m4s\n#EXT-X-ENDLIST',
			playlistUrl: 'https://cdn.example.com/subtitles.m3u8',
			baseUrl: 'http://192.168.1.1:3000',
			session: createMockSession(),
			registerResource,
			injectSubtitles: false,
			segmentFallbackExtension: 'vtt'
		});

		expect(result).toContain('/segment/res-0.vtt');
		expect(result).toContain('/segment/res-1.m4s');
		expect(result).not.toContain('/segment/res-0.ts');
	});

	it('rewrites LL-HLS part and preload hint resources as segments', () => {
		const result = rewrite(
			[
				'#EXTM3U',
				'#EXT-X-PART:DURATION=0.333,URI="part0.m4s"',
				'#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part1.m4s"'
			].join('\n')
		);

		expect(registered).toHaveLength(2);
		expect(registered[0].kind).toBe('segment');
		expect(registered[1].kind).toBe('segment');
		expect(result).toContain('/segment/res-0.m4s');
		expect(result).toContain('/segment/res-1.m4s');
	});

	describe('#EXT-X-MAP: (fMP4 init segment)', () => {
		it('classifies #EXT-X-MAP as segment with proper extension', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-TARGETDURATION:6',
				'#EXT-X-MAP:URI="https://cdn.example.com/init.mp4"',
				'#EXTINF:6.0,',
				'https://cdn.example.com/seg0.m4s'
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(result).toContain('/segment/res-0.mp4');
			expect(registered[0].kind).toBe('segment');
			expect(registered[0].extension).toBe('mp4');
			expect(registered[0].url).toBe('https://cdn.example.com/init.mp4');
		});

		it('handles #EXT-X-MAP with .m4s extension', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-MAP:URI="https://cdn.example.com/init.m4s"',
				'#EXTINF:6.0,',
				'https://cdn.example.com/seg0.m4s'
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(result).toContain('/segment/res-0.m4s');
			expect(registered[0].kind).toBe('segment');
			expect(registered[0].extension).toBe('m4s');
		});

		it('handles #EXT-X-MAP with extensionless URL (CDN-style)', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-MAP:URI="https://cdn.example.com/?v=abc123&safe="',
				'#EXTINF:6.0,',
				'https://cdn.example.com/?v=def456&safe='
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(registered[0].kind).toBe('segment');
			expect(result).toMatch(/\/segment\/res-0\.\w+/);
		});
	});

	describe('#EXT-X-MEDIA: (audio/subtitle renditions)', () => {
		it('classifies #EXT-X-MEDIA: URI as playlist', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-INDEPENDENT-SEGMENTS',
				'',
				'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio_aac",NAME="ENG",DEFAULT=YES,URI="https://cdn.example.com/audio.m3u8"',
				'#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="audio_aac"',
				'https://cdn.example.com/video.m3u8'
			].join('\n');

			const result = rewrite(playlist);

			expect(result).toContain('/playlist/res-0.m3u8');
			expect(registered[0].kind).toBe('playlist');
			expect(registered[0].extension).toBe('m3u8');
			expect(registered[0].url).toBe('https://cdn.example.com/audio.m3u8');
		});

		it('handles #EXT-X-MEDIA with extensionless CDN URL', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",DEFAULT=YES,URI="https://cdn.example.com/audio_track?format=m3u8"',
				'#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="audio"',
				'https://cdn.example.com/video.m3u8'
			].join('\n');

			const result = rewrite(playlist);

			expect(registered[0].kind).toBe('playlist');
			expect(result).toContain('/playlist/res-0.m3u8');
		});

		it('handles #EXT-X-MEDIA without URI attribute (group-level)', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",DEFAULT=YES,AUTOSELECT=YES',
				'#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="audio"',
				'https://cdn.example.com/video.m3u8'
			].join('\n');

			const result = rewrite(playlist);

			expect(result).not.toContain('/asset/');
			expect(result).toContain('/playlist/res-0.m3u8');
			expect(registered.length).toBe(1);
			expect(registered[0].kind).toBe('playlist');
		});
	});

	describe('#EXT-X-BITRATE between EXTINF and segment URL', () => {
		it('preserves EXTINF context through #EXT-X-BITRATE tag', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-TARGETDURATION:10',
				'#EXT-X-MAP:URI="https://cdn.example.com/init.mp4"',
				'#EXTINF:10.41667,',
				'#EXT-X-BITRATE:2016',
				'https://cdn.example.com/seg0.m4s',
				'#EXTINF:10.41667,',
				'#EXT-X-BITRATE:2455',
				'https://cdn.example.com/seg1.m4s'
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(registered[0].kind).toBe('segment');
			expect(registered[1].kind).toBe('segment');
			expect(registered[2].kind).toBe('segment');
			expect(result).toContain('/segment/res-1.m4s');
			expect(result).toContain('/segment/res-2.m4s');
		});

		it('preserves EXTINF context through #EXT-X-BITRATE with extensionless CDN URLs', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-TARGETDURATION:6',
				'#EXT-X-MAP:URI="https://cdn.example.com/?v=init&safe="',
				'#EXTINF:6.48533,',
				'#EXT-X-BITRATE:109',
				'https://cdn.example.com/?v=seg0&safe='
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(registered[0].kind).toBe('segment');
			expect(registered[1].kind).toBe('segment');
			expect(result).toMatch(/\/segment\/res-1\.\w+/);
		});

		it('preserves EXTINF context through multiple comment/extension lines', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-TARGETDURATION:10',
				'#EXTINF:10.0,',
				'#EXT-X-BITRATE:2000',
				'#EXT-X-PROGRAM-DATE-TIME:2024-01-01T00:00:00.000Z',
				'https://cdn.example.com/seg0.ts'
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(registered[0].kind).toBe('segment');
			expect(result).toContain('/segment/res-0.ts');
		});

		it('preserves STREAM-INF context through comment lines', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080',
				'# 1080p',
				'https://cdn.example.com/1080p.m3u8'
			].join('\n');

			const result = rewrite(playlist);

			expect(registered[0].kind).toBe('playlist');
			expect(result).toContain('/playlist/res-0.m3u8');
		});
	});

	describe('full fMP4 HLS with audio renditions (real-world scenario)', () => {
		it('correctly rewrites a full master + audio rendition master playlist', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:7',
				'#EXT-X-INDEPENDENT-SEGMENTS',
				'',
				'# Audio track1',
				'#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="en",GROUP-ID="audio_aac",NAME="ENG",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="https://cdn.example.com/audio_eng.m3u8"',
				'',
				'# 1080p',
				'#EXT-X-STREAM-INF:BANDWIDTH=3199143,AVERAGE-BANDWIDTH=3199143,RESOLUTION=1920x1080,CODECS="avc1.4d4028,mp4a.40.2",FRAME-RATE=24.000,VIDEO-RANGE=SDR,AUDIO="audio_aac",CLOSED-CAPTIONS=NONE',
				'https://cdn.example.com/1080p.m3u8',
				'# 720p',
				'#EXT-X-STREAM-INF:BANDWIDTH=1653861,AVERAGE-BANDWIDTH=1653861,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",FRAME-RATE=24.000,VIDEO-RANGE=SDR,AUDIO="audio_aac",CLOSED-CAPTIONS=NONE',
				'https://cdn.example.com/720p.m3u8'
			].join('\n');

			const result = rewrite(playlist);

			expect(registered[0].kind).toBe('playlist');
			expect(registered[0].url).toBe('https://cdn.example.com/audio_eng.m3u8');
			expect(result).toContain('/playlist/res-0.m3u8');

			expect(registered[1].kind).toBe('playlist');
			expect(registered[1].url).toBe('https://cdn.example.com/1080p.m3u8');
			expect(result).toContain('/playlist/res-1.m3u8');

			expect(registered[2].kind).toBe('playlist');
			expect(registered[2].url).toBe('https://cdn.example.com/720p.m3u8');
			expect(result).toContain('/playlist/res-2.m3u8');

			expect(result).not.toContain('/asset/');
		});

		it('correctly rewrites a media playlist with MAP, EXTINF, BITRATE, and fMP4 segments', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-TARGETDURATION:10',
				'#EXT-X-VERSION:7',
				'#EXT-X-MEDIA-SEQUENCE:0',
				'#EXT-X-PLAYLIST-TYPE:VOD',
				'#EXT-X-INDEPENDENT-SEGMENTS',
				'#EXT-X-MAP:URI="https://cdn.example.com/init.mp4"',
				'#EXTINF:10.41667,',
				'#EXT-X-BITRATE:2016',
				'https://cdn.example.com/seg0.m4s',
				'#EXTINF:10.41667,',
				'#EXT-X-BITRATE:2455',
				'https://cdn.example.com/seg1.m4s',
				'#EXT-X-ENDLIST'
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(registered[0].kind).toBe('segment');
			expect(registered[0].url).toBe('https://cdn.example.com/init.mp4');
			expect(result).toContain('/segment/res-0.mp4');

			expect(registered[1].kind).toBe('segment');
			expect(registered[1].url).toBe('https://cdn.example.com/seg0.m4s');
			expect(result).toContain('/segment/res-1.m4s');

			expect(registered[2].kind).toBe('segment');
			expect(registered[2].url).toBe('https://cdn.example.com/seg1.m4s');
			expect(result).toContain('/segment/res-2.m4s');

			expect(result).not.toContain('/asset/');
		});
	});

	describe('MPEG-TS streams (existing working providers)', () => {
		it('correctly rewrites simple MPEG-TS media playlist without MAP or MEDIA', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:3',
				'#EXT-X-TARGETDURATION:10',
				'#EXT-X-MEDIA-SEQUENCE:0',
				'#EXTINF:10.0,',
				'https://cdn.example.com/segment0.ts',
				'#EXTINF:10.0,',
				'https://cdn.example.com/segment1.ts',
				'#EXTINF:10.0,',
				'https://cdn.example.com/segment2.ts',
				'#EXT-X-ENDLIST'
			].join('\n');

			const result = rewrite(playlist, 'https://cdn.example.com/stream.m3u8');

			expect(registered.length).toBe(3);
			for (const reg of registered) {
				expect(reg.kind).toBe('segment');
				expect(reg.extension).toBe('ts');
			}
			expect(result).toContain('/segment/res-0.ts');
			expect(result).toContain('/segment/res-1.ts');
			expect(result).toContain('/segment/res-2.ts');
			expect(result).not.toContain('/asset/');
		});

		it('correctly rewrites master playlist with only STREAM-INF (no audio renditions)', () => {
			const playlist = [
				'#EXTM3U',
				'#EXT-X-VERSION:3',
				'#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
				'https://cdn.example.com/360p.m3u8',
				'#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720',
				'https://cdn.example.com/720p.m3u8'
			].join('\n');

			const result = rewrite(playlist);

			expect(registered.length).toBe(2);
			expect(registered[0].kind).toBe('playlist');
			expect(registered[1].kind).toBe('playlist');
			expect(result).not.toContain('/asset/');
		});
	});
});

describe('pickDefaultSubtitleIndex', () => {
	const tracks = (languages: string[]) =>
		languages.map((language, i) => ({
			id: `sub-${i}`,
			url: `https://cdn.example.com/${i}.vtt`,
			label: `Track ${i}`,
			language,
			isDefault: false
		}));

	it('prefers the track matching the highest-priority language', () => {
		const subtitles = tracks(['en', 'fr', 'de']);
		expect(pickDefaultSubtitleIndex(subtitles, ['fr', 'de'])).toBe(1);
	});

	it('falls through to later preferences when the first has no match', () => {
		const subtitles = tracks(['en', 'de', 'fr']);
		expect(pickDefaultSubtitleIndex(subtitles, ['es', 'de'])).toBe(1);
	});

	it('matches region/script variants of a base-tag preference', () => {
		const subtitles = tracks(['en', 'pt-BR']);
		expect(pickDefaultSubtitleIndex(subtitles, ['pt'])).toBe(1);
	});

	it('requires exact canonical tags for regional preferences', () => {
		const subtitles = tracks(['en', 'zh']);
		expect(pickDefaultSubtitleIndex(subtitles, ['zh-Hans'])).toBeNull();
	});

	it('ignores unresolvable track languages', () => {
		const subtitles = tracks(['en', 'und']);
		expect(pickDefaultSubtitleIndex(subtitles, ['fr'])).toBeNull();
	});

	it('returns null without preferences (positional fallback)', () => {
		const subtitles = tracks(['en', 'fr']);
		expect(pickDefaultSubtitleIndex(subtitles)).toBeNull();
		expect(pickDefaultSubtitleIndex(subtitles, [])).toBeNull();
	});

	it('uses the full requirement tuple when requirements are provided', () => {
		const base = tracks(['en', 'en', 'en']);
		const subtitles = [
			{ ...base[0], isForced: false, isHearingImpaired: false },
			{ ...base[1], isForced: true, isHearingImpaired: false },
			{ ...base[2], isForced: false, isHearingImpaired: true }
		];

		expect(
			pickDefaultSubtitleIndex(subtitles, undefined, [
				{ tag: 'en', variant: 'forced', accessibility: 'any' }
			])
		).toBe(1);

		expect(
			pickDefaultSubtitleIndex(subtitles, undefined, [
				{ tag: 'en', variant: 'regular', accessibility: 'require-hi' }
			])
		).toBe(2);

		// A regular requirement must not accept the forced track, and
		// exclude-hi must skip the HI track.
		expect(
			pickDefaultSubtitleIndex(subtitles, undefined, [
				{ tag: 'en', variant: 'regular', accessibility: 'exclude-hi' }
			])
		).toBe(0);
	});

	it('honors requirement order over track order', () => {
		const base = tracks(['fr', 'de']);
		const subtitles = [
			{ ...base[0], isForced: false, isHearingImpaired: false },
			{ ...base[1], isForced: false, isHearingImpaired: false }
		];

		expect(
			pickDefaultSubtitleIndex(subtitles, undefined, [
				{ tag: 'de', variant: 'regular', accessibility: 'any' },
				{ tag: 'fr', variant: 'regular', accessibility: 'any' }
			])
		).toBe(1);
	});
});

describe('rewriteSessionPlaylist relativeUrls', () => {
	it('emits root-relative segment URLs with no api key for cookie-authenticated players', () => {
		const out = rewriteSessionPlaylist({
			playlist: '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nseg-0.ts\n#EXT-X-ENDLIST',
			playlistUrl: 'https://cdn.example.com/live/index.m3u8',
			baseUrl: 'http://192.168.1.1:3000',
			session: createMockSession(),
			relativeUrls: true,
			registerResource,
			injectSubtitles: false
		});
		expect(out).toMatch(/^\#EXTM3U/);
		expect(out).toContain('/api/streaming/session/');
		expect(out).not.toContain('api_key');
		expect(out).not.toContain('http://192.168.1.1:3000');
	});
});
