/**
 * What an album's files are worth on the ladder that grades releases.
 *
 * A release is graded by its name and a file by what it contains, but both land
 * on a rung of the same music profile, so they can be compared.
 */

import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { trackFiles } from '#lib/server/db/schema.js';
import type { MusicReleaseCandidate } from './MusicSearchService.js';
import {
	matchesTier,
	parseMusicRelease,
	type MusicFormat,
	type MusicQualityProfile
} from './parse-release.js';

export interface GradableMusicFile {
	relativePath: string;
	bitrateKbps: number | null;
	bitDepth: number | null;
}

const FORMAT_BY_EXTENSION: Record<string, MusicFormat> = {
	'.flac': 'flac',
	'.alac': 'alac',
	'.wav': 'wav',
	'.aif': 'wav',
	'.aiff': 'wav',
	'.mp3': 'mp3',
	'.aac': 'aac',
	'.ogg': 'ogg',
	'.oga': 'ogg',
	'.opus': 'opus'
};

/** An .m4a holds AAC or Apple Lossless; only the bitrate tells them apart here. */
const M4A_LOSSLESS_KBPS = 400;

/**
 * An encoder misses its nominal bitrate by a few kbps ("AAC 256" measures 251).
 * Without the margin such a file would never reach the rung its release promised.
 */
const BITRATE_MARGIN = 1.05;

export function musicFileFormat(file: GradableMusicFile): MusicFormat {
	const extension = path.extname(file.relativePath).toLowerCase();
	if (extension === '.m4a') {
		return (file.bitrateKbps ?? 0) >= M4A_LOSSLESS_KBPS ? 'alac' : 'aac';
	}
	return FORMAT_BY_EXTENSION[extension] ?? 'unknown';
}

/** Rung of one file, 0 being the best. A file below the whole ladder gets its length. */
export function musicFileTier(profile: MusicQualityProfile, file: GradableMusicFile): number {
	const format = musicFileFormat(file);
	const lossless = format === 'flac' || format === 'alac' || format === 'wav';
	const index = profile.tiers.findIndex((tier) =>
		matchesTier(tier, {
			...parseMusicRelease(''),
			format,
			lossless,
			bitrateKbps: lossless || !file.bitrateKbps ? null : file.bitrateKbps * BITRATE_MARGIN,
			bitDepth: file.bitDepth
		})
	);
	return index >= 0 ? index : profile.tiers.length;
}

/** True for a release that would put real files on a better rung than `tier`. */
export function isMusicUpgrade(
	candidate: Pick<MusicReleaseCandidate, 'protocol' | 'tierIndex'>,
	tier: number
): boolean {
	return (
		candidate.protocol !== 'streaming' &&
		candidate.tierIndex !== undefined &&
		candidate.tierIndex >= 0 &&
		candidate.tierIndex < tier
	);
}

/** Rung the files on disk give an album today; null when it has none. */
export function currentAlbumTier(profile: MusicQualityProfile, albumId: string): number | null {
	return musicAlbumTier(
		profile,
		db
			.select({
				relativePath: trackFiles.relativePath,
				bitrateKbps: trackFiles.bitrateKbps,
				bitDepth: trackFiles.bitDepth
			})
			.from(trackFiles)
			.where(eq(trackFiles.albumId, albumId))
			.all()
	);
}

/**
 * Rung of a whole album: the one half of its files reach.
 *
 * The worst file would keep an album searching for ever because of one bonus
 * track no better release contains.
 */
export function musicAlbumTier(
	profile: MusicQualityProfile,
	files: GradableMusicFile[]
): number | null {
	if (files.length === 0) return null;
	const tiers = files.map((file) => musicFileTier(profile, file)).sort((a, b) => a - b);
	return tiers[Math.floor(tiers.length / 2)];
}
