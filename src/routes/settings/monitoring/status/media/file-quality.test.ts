import { describe, it, expect } from 'vitest';
import { describeFile, pickDisplayedFile, type TechnicalFilters } from './file-quality.js';

const NO_FILTERS: TechnicalFilters = {
	resolution: 'all',
	videoCodec: 'all',
	hdrFormat: 'all',
	audioCodec: 'all',
	container: 'all'
};

const uhd = describeFile({ resolution: '2160p', codec: 'hevc', hdr: 'HDR10' }, { height: 2160 });
const sd = describeFile({}, { width: 720, height: 480, videoCodec: 'h264' });
const hd = describeFile({ resolution: '1080p', codec: 'h264' }, { height: 1080 });

describe('pickDisplayedFile', () => {
	it('shows the representative file when no technical filter is active', () => {
		expect(pickDisplayedFile([uhd, sd], uhd, NO_FILTERS)).toBe(uhd);
	});

	it('matches a title by any of its files and shows that file', () => {
		const shown = pickDisplayedFile([uhd, sd], uhd, { ...NO_FILTERS, resolution: '480p' });
		expect(shown).toBe(sd);
	});

	it('requires combined filters to match the same file', () => {
		// HEVC is on the 4K file and 480p on another one: no single file has both.
		expect(
			pickDisplayedFile([uhd, sd], uhd, { ...NO_FILTERS, resolution: '480p', videoCodec: 'HEVC' })
		).toBeNull();
		expect(
			pickDisplayedFile([uhd, sd, hd], uhd, {
				...NO_FILTERS,
				resolution: '1080p',
				videoCodec: 'H264'
			})
		).toBe(hd);
	});

	it('filters probed non-HDR files as SDR', () => {
		expect(pickDisplayedFile([uhd, sd], uhd, { ...NO_FILTERS, hdrFormat: 'SDR' })).toBe(sd);
	});
});
