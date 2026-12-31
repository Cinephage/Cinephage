import { describe, expect, it } from 'vitest';
import { musicQualityTags } from './music-quality.js';

describe('musicQualityTags', () => {
	it('shows the format a release states', () => {
		expect(musicQualityTags({ format: 'flac', bitDepth: 24 })).toEqual({
			codec: 'FLAC',
			source: '24-bit'
		});
	});

	it('shows no codec for a format the name does not state', () => {
		// A release accepted by its indexer category keeps the format "unknown".
		expect(musicQualityTags({ format: 'unknown', bitDepth: 24 })).toEqual({ source: '24-bit' });
		expect(musicQualityTags({ format: 'unknown' })).toBeUndefined();
	});
});
