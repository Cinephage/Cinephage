import { describe, it, expect } from 'vitest';
import { getActivityAudioCodec } from './audio-codec.js';

const video = (releaseTitle: string) =>
	getActivityAudioCodec({ mediaType: 'movie', releaseTitle, quality: { codec: 'h265' } });

describe('getActivityAudioCodec', () => {
	it("uses an album's recorded format", () => {
		expect(
			getActivityAudioCodec({
				mediaType: 'album',
				releaseTitle: 'Artist - Album',
				quality: { codec: 'FLAC' }
			})
		).toBe('flac');
	});

	it('reads video audio from the release name, preferring the specific codec', () => {
		expect(video('Film.2020.2160p.DTS-HD.MA.5.1.H265')).toBe('dts-hd');
		expect(video('Film.2020.1080p.DDP5.1.H264')).toBe('eac3');
		expect(video('Film.2020.1080p.DD5.1.H264')).toBe('ac3');
		expect(video('Film.2020.1080p.AAC2.0')).toBe('aac');
		expect(video('Film.2020.1080p.H264')).toBeNull();
	});
});
