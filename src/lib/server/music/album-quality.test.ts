import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const { musicAlbumTier, musicFileTier } = await import('./album-quality.js');

const PROFILE = {
	id: 'p',
	name: 'p',
	allowFallback: true,
	formatScores: {},
	tiers: [
		{ label: '24-bit', lossless: true, minBitDepth: 24 },
		{ label: 'Lossless', lossless: true },
		{ label: 'High', formats: ['mp3' as const], minBitrateKbps: 320 },
		{ label: 'AAC', formats: ['aac' as const], minBitrateKbps: 256 }
	]
};
const file = (
	relativePath: string,
	bitrateKbps: number | null,
	bitDepth: number | null = null
) => ({
	relativePath,
	bitrateKbps,
	bitDepth
});

describe('musicFileTier', () => {
	it.each([
		['01.flac', 2800, 24, 0],
		['01.FLAC', 900, 16, 1],
		['01.m4a', 850, 16, 1],
		// An encoder never lands exactly on its nominal bitrate.
		['01.m4a', 251, null, 3],
		['01.mp3', 320, null, 2],
		['01.mp3', 192, null, 4],
		['01.opus', 160, null, 4],
		['01.mp3', null, null, 4]
	])('puts %s at %s kbps on rung %s', (name, bitrate, depth, tier) => {
		expect(musicFileTier(PROFILE, file(name, bitrate, depth))).toBe(tier);
	});
});

describe('musicAlbumTier', () => {
	it('is the rung most of the files reach, so one bonus track does not decide', () => {
		const flac = file('a.flac', 900, 16);
		const mp3 = file('b.mp3', 192);
		expect(musicAlbumTier(PROFILE, [flac, flac, mp3])).toBe(1);
		expect(musicAlbumTier(PROFILE, [flac, mp3, mp3])).toBe(4);
		expect(musicAlbumTier(PROFILE, [])).toBeNull();
	});
});
