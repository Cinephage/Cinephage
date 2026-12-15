import { describe, it, expect } from 'vitest';
import {
	resolutionTier,
	dimensionsToResolutionLabel,
	normalizeResolutionLabel
} from './resolution.js';

describe('resolutionTier', () => {
	it('classifies full-frame dimensions by height', () => {
		expect(resolutionTier(3840, 2160)).toBe(2160);
		expect(resolutionTier(2560, 1440)).toBe(1440);
		expect(resolutionTier(1920, 1080)).toBe(1080);
		expect(resolutionTier(1280, 720)).toBe(720);
		expect(resolutionTier(720, 576)).toBe(576);
		expect(resolutionTier(720, 480)).toBe(480);
	});

	it('keeps cropped widescreen releases in their tier', () => {
		expect(resolutionTier(1920, 800)).toBe(1080);
		expect(resolutionTier(3840, 1608)).toBe(2160);
		expect(resolutionTier(1280, 536)).toBe(720);
		expect(resolutionTier(1916, 796)).toBe(1080);
		expect(resolutionTier(3824, 1600)).toBe(2160);
	});

	it('keeps pillarboxed (narrow) frames in their tier', () => {
		expect(resolutionTier(1440, 1080)).toBe(1080);
		expect(resolutionTier(2880, 2160)).toBe(2160);
	});

	it('works with only one dimension', () => {
		expect(resolutionTier(undefined, 1080)).toBe(1080);
		expect(resolutionTier(1920, null)).toBe(1080);
	});

	it('returns 0 below 480p and null when unknown', () => {
		expect(resolutionTier(480, 360)).toBe(0);
		expect(resolutionTier(null, null)).toBeNull();
		expect(resolutionTier(0, 0)).toBeNull();
	});
});

describe('dimensionsToResolutionLabel', () => {
	it('maps tiers to dashboard labels', () => {
		expect(dimensionsToResolutionLabel(3840, 1608)).toBe('4K');
		expect(dimensionsToResolutionLabel(2560, 1440)).toBe('1080p');
		expect(dimensionsToResolutionLabel(1920, 800)).toBe('1080p');
		expect(dimensionsToResolutionLabel(1280, 720)).toBe('720p');
		expect(dimensionsToResolutionLabel(720, 576)).toBe('480p');
		expect(dimensionsToResolutionLabel(480, 360)).toBe('SD');
		expect(dimensionsToResolutionLabel(null, undefined)).toBeNull();
	});
});

describe('normalizeResolutionLabel', () => {
	it('folds parsed and probed spellings into one label set', () => {
		expect(normalizeResolutionLabel('2160p')).toBe('4K');
		expect(normalizeResolutionLabel('4k')).toBe('4K');
		expect(normalizeResolutionLabel('4K')).toBe('4K');
		expect(normalizeResolutionLabel('1080p')).toBe('1080p');
		expect(normalizeResolutionLabel('720p')).toBe('720p');
		expect(normalizeResolutionLabel('576p')).toBe('480p');
		expect(normalizeResolutionLabel('480p')).toBe('480p');
	});

	it('treats empty and unknown values as missing', () => {
		expect(normalizeResolutionLabel('unknown')).toBeNull();
		expect(normalizeResolutionLabel('')).toBeNull();
		expect(normalizeResolutionLabel(null)).toBeNull();
	});
});
