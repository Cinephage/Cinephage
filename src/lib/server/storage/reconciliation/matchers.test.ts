import { describe, it, expect } from 'vitest';
import {
	heightToResolution,
	extractResolution,
	extractVideoCodec,
	extractHdrFormat,
	classifyHdr,
	extractAudioCodec,
	extractContainer,
	logicalKey
} from './matchers.js';

describe('heightToResolution', () => {
	it('returns "4K" for 2160', () => {
		expect(heightToResolution(2160)).toBe('4K');
	});
	it('returns "4K" for heights above 2160', () => {
		expect(heightToResolution(3000)).toBe('4K');
	});
	it('returns "1080p" for 1080', () => {
		expect(heightToResolution(1080)).toBe('1080p');
	});
	it('returns "720p" for 720', () => {
		expect(heightToResolution(720)).toBe('720p');
	});
	it('returns "480p" for 480', () => {
		expect(heightToResolution(480)).toBe('480p');
	});
	it('returns "SD" for smaller heights', () => {
		expect(heightToResolution(360)).toBe('SD');
	});
	it('returns null for null/undefined', () => {
		expect(heightToResolution(null)).toBeNull();
		expect(heightToResolution(undefined)).toBeNull();
	});
});

describe('heightToResolution with width', () => {
	it('keeps cropped widescreen encodes in their tier', () => {
		expect(heightToResolution(800, 1920)).toBe('1080p');
		expect(heightToResolution(1608, 3840)).toBe('4K');
	});
});

describe('classifyHdr', () => {
	it('returns the HDR format when known', () => {
		expect(classifyHdr({ hdr: 'HDR10' }, null)).toBe('HDR10');
		expect(classifyHdr(null, { height: 2160, videoHdrFormat: 'dolbyVision' })).toBe('dolbyVision');
	});
	it('returns SDR only for probed files without HDR', () => {
		expect(classifyHdr(null, { height: 1080, videoCodec: 'h264' })).toBe('SDR');
		expect(classifyHdr({ hdr: 'sdr' }, null)).toBe('SDR');
	});
	it('returns null when there is no probe data', () => {
		expect(classifyHdr(null, null)).toBeNull();
		expect(classifyHdr({ resolution: '1080p' }, {})).toBeNull();
	});
});

describe('extractResolution', () => {
	it('normalizes parsed values to the dashboard label set', () => {
		expect(extractResolution({ resolution: '2160p' }, null)).toBe('4K');
	});
	it('falls back to dimensions when the parsed value is unknown', () => {
		expect(extractResolution({ resolution: 'unknown' }, { width: 1920, height: 800 })).toBe(
			'1080p'
		);
	});
	it('prefers quality.resolution when present', () => {
		expect(extractResolution({ resolution: '720p' }, { height: 2160 })).toBe('720p');
	});
	it('falls back to heightToResolution when quality.resolution missing', () => {
		expect(extractResolution({}, { height: 1080 })).toBe('1080p');
	});
	it('returns null when both missing', () => {
		expect(extractResolution(null, null)).toBeNull();
	});
});

describe('extractVideoCodec', () => {
	it('prefers quality.codec uppercased', () => {
		expect(extractVideoCodec({ codec: 'h264' }, null)).toBe('H264');
	});
	it('falls back to mediaInfo.videoCodec uppercased', () => {
		expect(extractVideoCodec({}, { videoCodec: 'hevc' })).toBe('HEVC');
	});
	it('returns null when both missing', () => {
		expect(extractVideoCodec(null, null)).toBeNull();
	});
});

describe('extractHdrFormat', () => {
	it('prefers quality.hdr', () => {
		expect(extractHdrFormat({ hdr: 'HDR10' }, { videoHdrFormat: 'dolbyVision' })).toBe('HDR10');
	});
	it('falls back to mediaInfo.videoHdrFormat', () => {
		expect(extractHdrFormat({}, { videoHdrFormat: 'HDR10Plus' })).toBe('HDR10Plus');
	});
	it('returns null when both missing', () => {
		expect(extractHdrFormat(null, null)).toBeNull();
	});
});

describe('extractAudioCodec', () => {
	it('returns mediaInfo.audioCodec uppercased', () => {
		expect(extractAudioCodec({ audioCodec: 'ac3' })).toBe('AC3');
	});
	it('returns null when missing', () => {
		expect(extractAudioCodec(null)).toBeNull();
	});
});

describe('extractContainer', () => {
	it('returns mediaInfo.containerFormat uppercased', () => {
		expect(extractContainer({ containerFormat: 'mkv' })).toBe('MKV');
	});
	it('returns null when missing', () => {
		expect(extractContainer(null)).toBeNull();
	});
});

describe('logicalKey', () => {
	it('builds a key from itemType, tmdbId, season, episode for episodes', () => {
		expect(logicalKey('episode', 1429, 1, 1)).toBe('episode:1429:1:1');
	});
	it('coalesces null season/episode to -1', () => {
		expect(logicalKey('episode', 1429, null, null)).toBe('episode:1429:-1:-1');
	});
	it('coalesces null tmdbId to "none"', () => {
		expect(logicalKey('movie', null, null, null)).toBe('movie:none:-1:-1');
	});
	it('matches a movie on tmdbId alone regardless of stray season/episode metadata', () => {
		// A movie with junk IndexNumber/ParentIndexNumber (e.g. Jellyfin reporting
		// season=1/episode=1 on a movie) must produce the same key as the canonical
		// movie row whose season/episode are null, so they reconcile into one item.
		const canonical = logicalKey('movie', 869, null, null);
		const withJunk = logicalKey('movie', 869, 1, 1);
		expect(withJunk).toBe(canonical);
		expect(withJunk).toBe('movie:869:-1:-1');
	});
});
