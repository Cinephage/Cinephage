import { describe, it, expect, vi } from 'vitest';
import { ALL_FORMATS } from './formats/index.js';
import { createScoringProfile } from '../../../test/fixtures/releases.js';

vi.mock('./formats/registry.js', () => ({
	getActiveFormats: () => ALL_FORMATS,
	readsLanguages: () => false,
	invalidateFormatCache: () => {}
}));

import {
	scoreRelease,
	isUpgrade,
	isIdentifiableRelease,
	isSameReleaseTitle,
	parseRelease
} from './scorer';
import { DEFAULT_PROFILES, BALANCED_PROFILE } from './profiles';
import { BANNED_SCORE } from './types';
import type { ScoringProfile } from './types';

// Profiles that support torrent-based release scoring (excludes streaming-only)
const TORRENT_PROFILES = DEFAULT_PROFILES.filter((p) => p.id !== 'streamer');

/**
 * Comprehensive tests for the scoring/upgrade system.
 * Tests run against ALL profiles to ensure correct behavior regardless of user's profile choice.
 */

// Test releases with varying quality/attributes
const TEST_RELEASES = {
	// High quality releases
	'4k-remux': 'Movie.2024.2160p.UHD.BluRay.REMUX.DTS-HD.MA-GROUP',
	'4k-webdl': 'Movie.2024.2160p.WEB-DL.DDP5.1.H.265-GROUP',
	'1080p-bluray': 'Movie.2024.1080p.BluRay.x264.DTS-GROUP',
	'1080p-webdl': 'Movie.2024.1080p.WEB-DL.DD5.1.H.264-GROUP',
	'720p-webdl': 'Movie.2024.720p.WEB-DL.x264-GROUP',
	'720p-hdtv': 'Movie.2024.720p.HDTV.x264-GROUP',

	// Size-optimized releases (YTS/YIFY) - valued in MICRO, penalized in BEST
	'yts-1080p': 'Movie.2024.1080p.BluRay.x264-YTS.MX',
	'yify-720p': 'Movie.2024.720p.BluRay.x264-YIFY',

	// Banned content (CAM, TS, Screeners) - banned in ALL profiles
	cam: 'Movie.2024.CAM.x264-GROUP',
	ts: 'Movie.2024.TS.x264-GROUP',
	hdts: 'Movie.2024.HDTS.x264-GROUP',
	screener: 'Movie.2024.DVDScr.x264-GROUP',
	telecine: 'Movie.2024.TC.x264-GROUP',
	telesync: 'Movie.2024.TELESYNC.x264-GROUP',

	// Subtitle formats
	hardsub: 'Movie.2024.1080p.WEB-DL.x264.HardSub-GROUP',

	// HDR variants
	'dolby-vision': 'Movie.2024.2160p.WEB-DL.DV.HDR.DDP5.1-GROUP',
	hdr10: 'Movie.2024.2160p.WEB-DL.HDR10.DDP5.1-GROUP',
	hdr10plus: 'Movie.2024.2160p.WEB-DL.HDR10Plus.DDP5.1-GROUP',

	// Audio formats
	atmos: 'Movie.2024.2160p.WEB-DL.DDP5.1.Atmos-GROUP',
	truehd: 'Movie.2024.2160p.BluRay.TrueHD.7.1-GROUP',
	'dts-x': 'Movie.2024.2160p.BluRay.DTS-X.MA-GROUP'
};

// Content that is universally banned (actual banned content via BANNED_SCORE)
const UNIVERSALLY_BANNED = ['cam', 'screener'] as const;

// Releases that are NEVER banned (may have different scores per profile)
const NEVER_BANNED = [
	'4k-remux',
	'4k-webdl',
	'1080p-bluray',
	'1080p-webdl',
	'720p-webdl',
	'yts-1080p',
	'yify-720p'
] as const;

describe('Scoring System - All Profiles', () => {
	// Run ALL tests against EVERY profile
	describe.each(DEFAULT_PROFILES)('Profile: $name', (profile: ScoringProfile) => {
		describe('Universal Bans', () => {
			it.each(UNIVERSALLY_BANNED)('should ban %s content', (releaseKey) => {
				const result = scoreRelease(TEST_RELEASES[releaseKey], profile);
				expect(result.isBanned).toBe(true);
			});
		});

		describe('Never Banned Releases', () => {
			it.each(NEVER_BANNED)('should NOT ban %s', (releaseKey) => {
				const result = scoreRelease(TEST_RELEASES[releaseKey], profile);
				expect(result.isBanned).toBe(false);
			});
		});

		describe('YTS/YIFY Scoring', () => {
			it('should NOT ban YTS releases (they are scored, not banned)', () => {
				const ytsResult = scoreRelease(TEST_RELEASES['yts-1080p'], profile);

				// YTS is NEVER banned in ANY profile
				expect(ytsResult.isBanned).toBe(false);
			});

			it('should NOT ban YIFY releases', () => {
				const yifyResult = scoreRelease(TEST_RELEASES['yify-720p'], profile);

				// YIFY is NEVER banned in ANY profile
				expect(yifyResult.isBanned).toBe(false);
			});
		});

		describe('Scoring Returns Valid Results', () => {
			it('should return valid totalScore for all test releases', () => {
				for (const [_key, release] of Object.entries(TEST_RELEASES)) {
					const result = scoreRelease(release, profile);

					expect(result).toBeDefined();
					expect(typeof result.totalScore).toBe('number');
					expect(result.profile).toBe(profile.name);
					expect(result.releaseName).toBe(release);

					// If banned, totalScore should be -Infinity
					if (result.isBanned) {
						expect(result.totalScore).toBe(-Infinity);
					}
				}
			});

			it('should include breakdown categories', () => {
				const result = scoreRelease(TEST_RELEASES['1080p-bluray'], profile);

				expect(result.breakdown).toBeDefined();
				expect(result.breakdown.resolution).toBeDefined();
				expect(result.breakdown.source).toBeDefined();
				expect(result.breakdown.codec).toBeDefined();
				expect(result.breakdown.audio).toBeDefined();
			});
		});

		describe('Quality Ordering (Profile-Aware)', () => {
			it('should score resolution based on profile preference', () => {
				const score4k = scoreRelease(TEST_RELEASES['4k-webdl'], profile);
				const score1080p = scoreRelease(TEST_RELEASES['1080p-webdl'], profile);

				// Most profiles prefer 4K over 1080p
				// But Compact prefers smaller files, so 1080p > 4K
				if (profile.name === 'Compact') {
					// Compact profile: 1080p scores higher than 4K
					expect(score1080p.breakdown.resolution.score).toBeGreaterThan(
						score4k.breakdown.resolution.score
					);
				} else {
					// Other profiles: 4K >= 1080p
					expect(score4k.breakdown.resolution.score).toBeGreaterThanOrEqual(
						score1080p.breakdown.resolution.score
					);
				}
			});

			it('should score 1080p releases higher than 720p', () => {
				const score1080p = scoreRelease(TEST_RELEASES['1080p-webdl'], profile);
				const score720p = scoreRelease(TEST_RELEASES['720p-webdl'], profile);

				expect(score1080p.breakdown.resolution.score).toBeGreaterThanOrEqual(
					score720p.breakdown.resolution.score
				);
			});
		});

		describe('Banned Content Has Negative Total', () => {
			it('should return -Infinity for banned content', () => {
				const result = scoreRelease(TEST_RELEASES['cam'], profile);

				expect(result.isBanned).toBe(true);
				expect(result.totalScore).toBe(-Infinity);
			});
		});
	});
});

describe('Upgrade Detection - Torrent Profiles', () => {
	// Uses TORRENT_PROFILES because streaming profile doesn't have torrent format scores
	describe.each(TORRENT_PROFILES)('Profile: $name', (profile: ScoringProfile) => {
		describe('Resolution Upgrades', () => {
			it('should identify 720p → 1080p as upgrade', () => {
				const result = isUpgrade(
					TEST_RELEASES['720p-webdl'],
					TEST_RELEASES['1080p-webdl'],
					profile
				);
				expect(result.isUpgrade).toBe(true);
				expect(result.improvement).toBeGreaterThan(0);
			});

			it('should handle 1080p → 4K based on profile preference', () => {
				const result = isUpgrade(TEST_RELEASES['1080p-webdl'], TEST_RELEASES['4k-webdl'], profile);
				// Whether this is an upgrade depends on the profile
				// ALL profiles now consider 4K HEVC WEB-DL as good or better than 1080p
				// Even Compact: 4K HEVC WEB-DL is efficient and acceptable
				expect(result.isUpgrade).toBe(true);
				expect(result.improvement).toBeGreaterThan(0);
			});

			it('should NOT identify 1080p → 720p as upgrade (downgrade)', () => {
				const result = isUpgrade(
					TEST_RELEASES['1080p-webdl'],
					TEST_RELEASES['720p-webdl'],
					profile
				);
				expect(result.isUpgrade).toBe(false);
				expect(result.improvement).toBeLessThan(0);
			});

			it('should NOT identify same quality as upgrade', () => {
				const result = isUpgrade(
					TEST_RELEASES['1080p-webdl'],
					TEST_RELEASES['1080p-webdl'],
					profile
				);
				expect(result.isUpgrade).toBe(false);
				expect(result.improvement).toBe(0);
			});
		});

		describe('Banned Content Cannot Be Upgrade', () => {
			it('should NOT identify CAM as upgrade from any quality', () => {
				const result = isUpgrade(TEST_RELEASES['720p-webdl'], TEST_RELEASES['cam'], profile);
				// Banned content cannot be an upgrade regardless of score
				expect(result.isUpgrade).toBe(false);
				expect(result.candidate.isBanned).toBe(true);
			});

			it('should NOT identify screener as upgrade from any quality', () => {
				const result = isUpgrade(TEST_RELEASES['720p-webdl'], TEST_RELEASES['screener'], profile);
				expect(result.isUpgrade).toBe(false);
				expect(result.candidate.isBanned).toBe(true);
			});
		});

		describe('Upgrade Options', () => {
			it('should respect minimumImprovement option', () => {
				// 720p → 1080p should be a small enough upgrade
				const withNoMin = isUpgrade(
					TEST_RELEASES['720p-webdl'],
					TEST_RELEASES['1080p-webdl'],
					profile,
					{ minimumImprovement: 0 }
				);

				// But not if we require huge improvement
				const withHugeMin = isUpgrade(
					TEST_RELEASES['720p-webdl'],
					TEST_RELEASES['1080p-webdl'],
					profile,
					{ minimumImprovement: 999999 }
				);

				expect(withNoMin.isUpgrade).toBe(true);
				expect(withHugeMin.isUpgrade).toBe(false);
			});

			it('should respect allowSidegrade option', () => {
				// Same release - no improvement
				const withoutSidegrade = isUpgrade(
					TEST_RELEASES['1080p-webdl'],
					TEST_RELEASES['1080p-webdl'],
					profile,
					{ allowSidegrade: false }
				);

				const withSidegrade = isUpgrade(
					TEST_RELEASES['1080p-webdl'],
					TEST_RELEASES['1080p-webdl'],
					profile,
					{ allowSidegrade: true }
				);

				expect(withoutSidegrade.isUpgrade).toBe(false);
				// With sidegrade allowed, 0 improvement should pass
				expect(withSidegrade.isUpgrade).toBe(true);
			});
		});
	});
});

describe('Edge Cases - All Profiles', () => {
	describe.each(DEFAULT_PROFILES)('Profile: $name', (profile: ScoringProfile) => {
		it('should handle empty release name gracefully', () => {
			const result = scoreRelease('', profile);
			expect(result).toBeDefined();
			expect(typeof result.totalScore).toBe('number');
		});

		it('should handle release with minimal info', () => {
			const result = scoreRelease('Movie.2024-GROUP', profile);
			expect(result).toBeDefined();
			expect(result.isBanned).toBe(false); // Unknown quality shouldn't be banned
		});

		it('should parse complex release names correctly', () => {
			const complexRelease =
				'Movie.2024.PROPER.REPACK.2160p.UHD.BluRay.REMUX.HDR.DV.TrueHD.7.1.Atmos-GROUP';
			const result = scoreRelease(complexRelease, profile);

			expect(result).toBeDefined();
			expect(result.isBanned).toBe(false);
		});
	});
});

describe('Profile-Specific Behavior', () => {
	it('should have different scoring strategies across profiles', () => {
		const qualityProfile = DEFAULT_PROFILES.find((p) => p.name === 'Quality');
		const compactProfile = DEFAULT_PROFILES.find((p) => p.name === 'Compact');

		expect(qualityProfile).toBeDefined();
		expect(compactProfile).toBeDefined();

		if (qualityProfile && compactProfile) {
			// YTS is valued more in Compact profile than Quality profile
			// This tests the formatScores differ between profiles
			const ytsInQuality = scoreRelease(TEST_RELEASES['yts-1080p'], qualityProfile);
			const ytsInCompact = scoreRelease(TEST_RELEASES['yts-1080p'], compactProfile);

			// Both NOT banned
			expect(ytsInQuality.isBanned).toBe(false);
			expect(ytsInCompact.isBanned).toBe(false);

			// But different total scores
			expect(ytsInCompact.totalScore).toBeGreaterThan(ytsInQuality.totalScore);
		}
	});

	it('should have consistent ban rules for CAM across all profiles', () => {
		const camScores = DEFAULT_PROFILES.map((profile) => ({
			profile: profile.name,
			result: scoreRelease(TEST_RELEASES['cam'], profile)
		}));

		// CAM should be banned in ALL profiles
		camScores.forEach(({ result }) => {
			expect(result.isBanned).toBe(true);
		});
	});

	it('all 4 default profiles should exist', () => {
		expect(DEFAULT_PROFILES.length).toBeGreaterThanOrEqual(4);

		const profileNames = DEFAULT_PROFILES.map((p) => p.name);
		expect(profileNames).toContain('Quality');
		expect(profileNames).toContain('Balanced');
		expect(profileNames).toContain('Compact');
		expect(profileNames).toContain('Streamer');
	});

	it('should score canonical parsed audio fields from parser output', () => {
		const compactProfile = DEFAULT_PROFILES.find((p) => p.name === 'Compact');
		expect(compactProfile).toBeDefined();

		if (compactProfile) {
			const release =
				'Avatar.Fire.and.Ash.2025.Hybrid.1080p.MA.WEBRIP.DDP7.1.DoVi.HDR10P.x265.HuN-TRiNiTY';
			const result = scoreRelease(release, compactProfile);

			expect(result.matchedFormats.some((f) => f.format.id === 'audio-ddplus')).toBe(true);
			expect(result.matchedFormats.some((f) => f.format.id === 'codec-x265')).toBe(true);
			expect(result.matchedFormats.some((f) => f.format.id === 'source-webrip')).toBe(true);
		}
	});

	it('should not award YTS group score from indexer/title heuristics alone', () => {
		const compactProfile = DEFAULT_PROFILES.find((p) => p.name === 'Compact');
		expect(compactProfile).toBeDefined();

		if (compactProfile) {
			const result = scoreRelease('Avatar: Fire and Ash (2025) 720p web x264', compactProfile);

			expect(result.matchedFormats.some((f) => f.format.id === 'group-yts')).toBe(false);
		}
	});
});

describe('Size Validation - All Profiles', () => {
	describe.each(DEFAULT_PROFILES)('Profile: $name', (profile: ScoringProfile) => {
		it('should validate movie size when context provided', () => {
			// Test with a 50GB file (likely too big for most profiles)
			const result = scoreRelease(
				TEST_RELEASES['1080p-bluray'],
				profile,
				undefined,
				50 * 1024 * 1024 * 1024, // 50GB in bytes
				{ mediaType: 'movie' }
			);

			expect(result).toBeDefined();
			// Size rejection depends on profile settings
			if (profile.movieMaxSizeGb && Number(profile.movieMaxSizeGb) < 50) {
				expect(result.sizeRejected).toBe(true);
			}
		});

		it('should validate episode size when context provided', () => {
			// Test with a 5GB episode (likely too big)
			const result = scoreRelease(
				TEST_RELEASES['1080p-webdl'],
				profile,
				undefined,
				5 * 1024 * 1024 * 1024, // 5GB in bytes
				{ mediaType: 'tv', isSeasonPack: false }
			);

			expect(result).toBeDefined();
			// Just ensure it returns valid result - rejection depends on profile
			expect(typeof result.sizeRejected).toBe('boolean');
		});

		it('should handle season packs with episode count', () => {
			// 10GB season pack with 10 episodes = 1GB per episode
			const result = scoreRelease(
				TEST_RELEASES['1080p-webdl'],
				profile,
				undefined,
				10 * 1024 * 1024 * 1024,
				{ mediaType: 'tv', isSeasonPack: true, episodeCount: 10 }
			);

			expect(result).toBeDefined();
			expect(typeof result.sizeRejected).toBe('boolean');
		});

		it('should skip size validation for season pack without episode count', () => {
			const result = scoreRelease(
				TEST_RELEASES['1080p-webdl'],
				profile,
				undefined,
				10 * 1024 * 1024 * 1024,
				{ mediaType: 'tv', isSeasonPack: true, episodeCount: 0 }
			);

			// Implementation skips size validation when episode count is unknown
			// This allows the release through - user can evaluate size manually
			expect(result.sizeRejected).toBe(false);
		});
	});
});

describe('Protocol Restrictions', () => {
	// Const adapter (VariableDeclaration, not FunctionDeclaration - not subject to the create* ban)
	const buildProtocolProfile = (
		allowedProtocols: ('torrent' | 'usenet' | 'streaming')[]
	): ScoringProfile => createScoringProfile({ allowedProtocols }) as unknown as ScoringProfile;

	it('should reject torrent when profile only allows usenet', () => {
		const usenetOnlyProfile = buildProtocolProfile(['usenet']);

		// Note: protocol is the 6th parameter: (releaseName, profile, attributes, fileSizeBytes, sizeContext, protocol)
		const result = scoreRelease(
			TEST_RELEASES['1080p-bluray'],
			usenetOnlyProfile,
			undefined, // attributes
			undefined, // fileSizeBytes
			undefined, // sizeContext
			'torrent' // protocol
		);

		expect(result.protocolRejected).toBe(true);
		expect(result.protocolRejectionReason).toContain('torrent');
		expect(result.protocolRejectionReason).toContain('usenet');
	});

	it('should accept usenet when profile allows usenet', () => {
		const usenetOnlyProfile = buildProtocolProfile(['usenet']);

		const result = scoreRelease(
			TEST_RELEASES['1080p-bluray'],
			usenetOnlyProfile,
			undefined,
			undefined,
			undefined,
			'usenet'
		);

		expect(result.protocolRejected).toBe(false);
		expect(result.protocolRejectionReason).toBeUndefined();
	});

	it('should accept any protocol when no restriction is set', () => {
		// Default profiles don't have allowedProtocols set
		const noRestrictionProfile = DEFAULT_PROFILES.find((p) => p.name === 'Balanced')!;

		const torrentResult = scoreRelease(
			TEST_RELEASES['1080p-bluray'],
			noRestrictionProfile,
			undefined,
			undefined,
			undefined,
			'torrent'
		);
		const usenetResult = scoreRelease(
			TEST_RELEASES['1080p-bluray'],
			noRestrictionProfile,
			undefined,
			undefined,
			undefined,
			'usenet'
		);

		expect(torrentResult.protocolRejected).toBe(false);
		expect(usenetResult.protocolRejected).toBe(false);
	});

	it('should accept streaming protocol when profile allows streaming', () => {
		const streamingProfile = buildProtocolProfile(['streaming']);

		const result = scoreRelease(
			TEST_RELEASES['1080p-webdl'],
			streamingProfile,
			undefined,
			undefined,
			undefined,
			'streaming'
		);

		expect(result.protocolRejected).toBe(false);
	});

	it('should reject streaming when profile only allows torrent and usenet', () => {
		const downloadOnlyProfile = buildProtocolProfile(['torrent', 'usenet']);

		const result = scoreRelease(
			TEST_RELEASES['1080p-webdl'],
			downloadOnlyProfile,
			undefined,
			undefined,
			undefined,
			'streaming'
		);

		expect(result.protocolRejected).toBe(true);
	});

	it('protocol-rejected releases should not meet minimum requirements', () => {
		const usenetOnlyProfile = buildProtocolProfile(['usenet']);

		const result = scoreRelease(
			TEST_RELEASES['1080p-bluray'],
			usenetOnlyProfile,
			undefined,
			undefined,
			undefined,
			'torrent'
		);

		expect(result.protocolRejected).toBe(true);
		expect(result.meetsMinimum).toBe(false);
	});
});

describe('Season Pack and Episode Scoring', () => {
	// Note: Pack preference bonuses (complete series, multi-season, single season)
	// are defined in types.ts but not currently applied in scorer.ts.
	// These tests verify the current scoring behavior.

	describe.each(TORRENT_PROFILES)('Profile: $name', (profile: ScoringProfile) => {
		it('should score TV releases consistently', () => {
			const regularEpisode = scoreRelease(
				'Show.S01E01.1080p.WEB-DL.x264-GROUP',
				profile,
				undefined,
				undefined,
				{ mediaType: 'tv', isSeasonPack: false }
			);

			const seasonPack = scoreRelease(
				'Show.S01.1080p.WEB-DL.x264-GROUP',
				profile,
				undefined,
				undefined,
				{ mediaType: 'tv', isSeasonPack: true }
			);

			// Both should be valid scored releases
			expect(regularEpisode.isBanned).toBe(false);
			expect(seasonPack.isBanned).toBe(false);
			expect(regularEpisode.totalScore).toBeGreaterThan(0);
			expect(seasonPack.totalScore).toBeGreaterThan(0);
		});

		it('should score individual episodes consistently', () => {
			const episode1 = scoreRelease(
				'Show.S01E01.1080p.WEB-DL.x264-GROUP',
				profile,
				undefined,
				undefined,
				{ mediaType: 'tv', isSeasonPack: false }
			);

			const episode2 = scoreRelease(
				'Show.S01E02.1080p.WEB-DL.x264-GROUP',
				profile,
				undefined,
				undefined,
				{ mediaType: 'tv', isSeasonPack: false }
			);

			// Individual episodes with same quality should have identical scores
			expect(episode1.totalScore).toBe(episode2.totalScore);
		});

		it('should handle season pack size context for validation', () => {
			// Season pack with valid size should not be rejected for size
			const result = scoreRelease(
				'Show.S01.1080p.WEB-DL.x264-GROUP',
				profile,
				undefined,
				5 * 1024 * 1024 * 1024, // 5GB total
				{ mediaType: 'tv', isSeasonPack: true, episodeCount: 10 } // 500MB per episode
			);

			expect(result).toBeDefined();
			// Size validation uses per-episode calculation for season packs
			expect(typeof result.sizeRejected).toBe('boolean');
		});
	});

	it('should score same quality releases equally regardless of pack type', () => {
		const profile = DEFAULT_PROFILES.find((p) => p.name === 'Balanced')!;

		const singleEpisode = scoreRelease(
			'Show.S01E01.1080p.WEB-DL.x264-GROUP',
			profile,
			undefined,
			undefined,
			{ mediaType: 'tv', isSeasonPack: false }
		);

		const seasonPack = scoreRelease(
			'Show.S01.1080p.WEB-DL.x264-GROUP',
			profile,
			undefined,
			undefined,
			{ mediaType: 'tv', isSeasonPack: true }
		);

		// Current implementation: same quality = same score
		// (Pack bonuses are not applied in current scorer implementation)
		expect(singleEpisode.totalScore).toBe(seasonPack.totalScore);
	});
});

describe('Glued channel-digit audio parsing (#585)', () => {
	it('detects FLAC1.0 and lets the Bluray encode outrank the REMUX under Balanced', () => {
		const remux = scoreRelease(
			'And.Justice.for.All.1979.1080p.BluRay.REMUX.AVC.FLAC.1.0-ZnP',
			BALANCED_PROFILE
		);
		const encode = scoreRelease(
			'And.Justice.for.All.1979.1080p.BluRay.FLAC1.0.x264-ZoroSenpai',
			BALANCED_PROFILE
		);

		// Both detect FLAC now, so the encode's +50 Bluray-vs-Remux source
		// edge decides: 200+200+10+80 = 490 beats 200+150+10+80 = 440.
		// Before the parser fix the encode lost FLAC's 80 points (410 < 440).
		expect(encode.totalScore).toBe(490);
		expect(remux.totalScore).toBe(440);
	});
});

describe('Combo HDR releases (#640)', () => {
	const COMBO = 'Movie.2024.2160p.WEB-DL.DDP5.1.DV.HDR10+.H.265-GROUP';
	const DV_ONLY = 'Movie.2024.2160p.WEB-DL.DDP5.1.DV.H.265-GROUP';

	it('detects both formats and keeps the best as the headline', () => {
		const result = scoreRelease(COMBO, BALANCED_PROFILE);
		const parsed = parseRelease(COMBO);

		expect(parsed.hdrFormats).toEqual(['dolby-vision', 'hdr10+']);
		expect(parsed.hdr).toBe('dolby-vision');
		expect(result.matchedFormats.map((f) => f.format.id)).toContain('hdr-hdr10plus');
	});

	it('scores HDR once so a combo is not double-counted', () => {
		const combo = scoreRelease(COMBO, BALANCED_PROFILE);
		const dvOnly = scoreRelease(DV_ONLY, BALANCED_PROFILE);

		expect(combo.breakdown.hdr.score).toBe(dvOnly.breakdown.hdr.score);
		expect(combo.breakdown.hdr.formats).toEqual(['Dolby Vision']);
	});

	it('exposes every detected format for requirement and ban checks', () => {
		// matchedFormats is the full detection set, not the scoring subset.
		const result = scoreRelease(COMBO, BALANCED_PROFILE);
		const ids = result.matchedFormats.map((f) => f.format.id);

		expect(ids).toContain('hdr-dolby-vision');
		expect(ids).toContain('hdr-hdr10plus');
	});

	it('bans a combo when the lower-priority format is banned', () => {
		// A banned HDR10+ must not be hidden by DV winning mutual exclusivity.
		const profile = createScoringProfile({
			id: 'ban-hdr10plus',
			formatScores: { 'hdr-hdr10plus': BANNED_SCORE, 'hdr-dolby-vision': 100 }
		}) as unknown as ScoringProfile;
		const result = scoreRelease(COMBO, profile);

		expect(result.isBanned).toBe(true);
		expect(result.bannedReasons).toContain('HDR10+');
		expect(result.totalScore).toBe(-Infinity);
	});

	it('does not ban a DV-only release for the HDR10+ rule', () => {
		const profile = createScoringProfile({
			id: 'ban-hdr10plus-dv-only',
			formatScores: { 'hdr-hdr10plus': BANNED_SCORE, 'hdr-dolby-vision': 100 }
		}) as unknown as ScoringProfile;

		expect(scoreRelease(DV_ONLY, profile).isBanned).toBe(false);
	});
});

describe('Upgrade Detection - existing file without a release name', () => {
	const bluray720 = 'The.Mummy.1999.720p.BluRay.x264-SPARKS';
	const bluray1080 = 'The.Mummy.1999.1080p.BluRay.x264-SPARKS';
	const attrs720 = { ...parseRelease('The Mummy 1999 720p'), resolution: '720p' as const };

	it('identifies release names by their source or group, not clean library names', () => {
		expect(isIdentifiableRelease(bluray720)).toBe(true);
		expect(isIdentifiableRelease('Movie (2020) [WEBDL-1080p]')).toBe(true);
		expect(isIdentifiableRelease('Movies/The Mummy (1999)/The Mummy (1999).mkv')).toBe(false);
		expect(isIdentifiableRelease('The Mummy (1999) - 720p')).toBe(false);
	});

	it.each([
		'The Mummy.mkv',
		'Spider-Man.mkv',
		'The Mummy (1999)-cd1.mkv',
		'The Mummy (1999) [imdbid-tt0120616].mkv',
		'The Mummy (1999) [imdbid-tt0120616] [720p].mkv',
		'Season 01/Show - S01E01.mkv',
		'Season 01/Show S01E01.mkv',
		'Season 01/Show - S01E01-E02.mkv',
		'The Office (US) - S01E01.mkv'
	])('does not take the end of the library name "%s" for a release group', (name) => {
		expect(isIdentifiableRelease(name)).toBe(false);
		const result = isUpgrade(name, bluray720, BALANCED_PROFILE, { existingAttrs: attrs720 });
		expect(result.existingUnidentified).toBe(true);
		expect(result.isUpgrade).toBe(false);
	});

	it.each(['Web of Lies (2009).mkv', 'Cam (2018).mkv', 'Web Show - S01E02 - Pilot.mkv'])(
		'does not take a word of the title "%s" for a source',
		(name) => {
			expect(isIdentifiableRelease(name)).toBe(false);
			expect(isUpgrade(name, bluray720, BALANCED_PROFILE).isUpgrade).toBe(false);
		}
	);

	it.each([
		'Web.of.Lies.2009.720p.WEBRip.x264-GRP',
		'Movie.2020.1080p.x265-GRP',
		'[SubsPlease] Show - 01 (1080p)',
		'Show.S01E01.HDTV',
		'Movie 720p BluRay',
		'The.Mummy.1999.CAM.x264-GRP'
	])('still identifies "%s"', (name) => {
		expect(isIdentifiableRelease(name)).toBe(true);
	});

	it('does not call a same-resolution release an upgrade over a clean-named file', () => {
		const result = isUpgrade('The Mummy (1999).mkv', bluray720, BALANCED_PROFILE, {
			existingAttrs: attrs720
		});
		expect(result.existingUnidentified).toBe(true);
		expect(result.isUpgrade).toBe(false);
	});

	it('still upgrades a clean-named file to a higher resolution', () => {
		const result = isUpgrade('The Mummy (1999).mkv', bluray1080, BALANCED_PROFILE, {
			existingAttrs: attrs720
		});
		expect(result.isUpgrade).toBe(true);
	});

	it('never upgrades when neither the name nor media info gives a resolution', () => {
		const result = isUpgrade('The Mummy (1999).mkv', bluray1080, BALANCED_PROFILE);
		expect(result.isUpgrade).toBe(false);
	});

	it('keeps comparing scores when the existing name is a release title', () => {
		const result = isUpgrade('The.Mummy.1999.720p.HDTV.x264-GRP', bluray720, BALANCED_PROFILE);
		expect(result.existingUnidentified).toBeUndefined();
	});

	describe('when the name gives the source but no release group', () => {
		const renamed = 'The Mummy (1999) Bluray-1080p.mkv';

		it('does not replace the file for the reputation of the new group alone', () => {
			const known = 'The.Mummy.1999.1080p.BluRay.x264-DON';
			const result = isUpgrade(renamed, known, BALANCED_PROFILE, {
				minimumImprovement: BALANCED_PROFILE.minScoreIncrement
			});
			expect(result.candidate.breakdown.releaseGroupTier.score).toBeGreaterThan(20);
			expect(result.isUpgrade).toBe(false);
		});

		it('still replaces it for a better source or resolution', () => {
			const options = { minimumImprovement: BALANCED_PROFILE.minScoreIncrement };
			expect(
				isUpgrade(
					'The Mummy (1999) Bluray-720p.mkv',
					'The.Mummy.1999.1080p.BluRay.x264-DON',
					BALANCED_PROFILE,
					options
				).isUpgrade
			).toBe(true);
			expect(
				isUpgrade(
					'The Mummy (1999) HDTV-1080p.mkv',
					'The.Mummy.1999.1080p.BluRay.x264-DON',
					BALANCED_PROFILE,
					options
				).isUpgrade
			).toBe(true);
		});

		it('counts the new group when the file is known to come from another one', () => {
			const result = isUpgrade(renamed, 'The.Mummy.1999.1080p.BluRay.x264-DON', BALANCED_PROFILE, {
				minimumImprovement: BALANCED_PROFILE.minScoreIncrement,
				existingAttrs: { ...parseRelease(renamed), releaseGroup: 'NOBODY' }
			});
			expect(result.isUpgrade).toBe(true);
		});

		it.each([
			'The Mummy (1999) [imdbid-tt0120616] [Bluray-720p].mkv',
			'The Mummy (1999) [Bluray-720p] [imdbid-tt0120616].mkv'
		])('does not take the IMDb id in "%s" for a known group', (name) => {
			const known = 'The.Mummy.1999.720p.BluRay-DON';
			const options = { minimumImprovement: BALANCED_PROFILE.minScoreIncrement };
			// From the name alone, and with the group as a library scan stores it.
			const scanned = { ...parseRelease(name), releaseGroup: 'tt0120616' };
			for (const existingAttrs of [undefined, scanned]) {
				const result = isUpgrade(name, known, BALANCED_PROFILE, { ...options, existingAttrs });
				expect(result.candidate.breakdown.releaseGroupTier.score).toBeGreaterThan(20);
				expect(result.isUpgrade).toBe(false);
			}
		});

		it('still holds a poor group against the new release', () => {
			const poor = 'The.Mummy.1999.1080p.BluRay.x264-YIFY';
			const result = isUpgrade(renamed, poor, BALANCED_PROFILE);
			expect(result.improvement).toBe(result.candidate.totalScore - result.existing.totalScore);
		});
	});
});

describe('Upgrade Detection - a release with a missing audio language', () => {
	const file = 'The.Mummy.1999.1080p.BluRay.x264-DON';
	const equal = 'The.Mummy.1999.German.DL.1080p.BluRay.x264-DON';
	const upgrade = (candidate: string, options = {}, existing = file, profile = BALANCED_PROFILE) =>
		isUpgrade(existing, candidate, profile, {
			minimumImprovement: 500,
			closesAudioGap: true,
			...options
		});

	it('is an upgrade at equal quality, whatever the minimum improvement', () => {
		expect(upgrade(equal)).toMatchObject({ isUpgrade: true, closesAudioGap: true, improvement: 0 });
		expect(upgrade(equal, { closesAudioGap: false }).isUpgrade).toBe(false);
	});

	it('is not one with a worse source or resolution, even if downgrades are allowed', () => {
		const lenient = { ...BALANCED_PROFILE, preventDowngrades: false };
		for (const profile of [BALANCED_PROFILE, lenient]) {
			for (const worse of [
				equal.replace('BluRay', 'HDTV'),
				equal.replace('1080p', '720p'),
				equal.replace('DON', 'YTS')
			]) {
				expect(upgrade(worse, {}, file, profile).isUpgrade, worse).toBe(false);
			}
		}
	});

	it('does not count a lower resolution as equal when the profile scores it the same', () => {
		const flat = { ...BALANCED_PROFILE, formatScores: {}, preventDowngrades: false };
		expect(upgrade(equal, {}, file, flat).isUpgrade).toBe(true);
		expect(upgrade(equal.replace('1080p', '720p'), {}, file, flat).isUpgrade).toBe(false);
	});

	it('is not one when the existing name does not identify a release', () => {
		const attrs = { existingAttrs: { ...parseRelease('The Mummy (1999)'), resolution: '1080p' } };
		expect(upgrade(equal, attrs, 'The Mummy (1999).mkv').isUpgrade).toBe(false);
	});

	it('is not one when it is a stream, whose audio is never checked', () => {
		const anyProtocol = {
			...BALANCED_PROFILE,
			allowedProtocols: ['torrent', 'usenet', 'streaming'] as const
		} as unknown as typeof BALANCED_PROFILE;
		const as = (candidateProtocol: string) =>
			upgrade(equal, { candidateProtocol, existingProtocol: candidateProtocol }, file, anyProtocol);
		expect(as('usenet').isUpgrade).toBe(true);
		expect(
			upgrade(equal, { candidateProtocol: 'streaming' }, file, anyProtocol)
		).not.toHaveProperty('closesAudioGap');
	});
});

describe('isSameReleaseTitle', () => {
	const title = 'Movie.2024.German.DL.1080p.WEB-DL.DD5.1.H.264-GRP';

	it.each([
		['other separators', 'Movie 2024 German DL 1080p WEB DL DD5 1 H 264 GRP'],
		['underscores and case', 'movie_2024_german_dl_1080p_web-dl_dd5.1_h.264-grp'],
		['brackets around words', 'Movie (2024) German DL [1080p] WEB-DL DD5.1 H.264-GRP'],
		['a site tag at the end', `${title}[rartv]`],
		['a site domain at the end', `${title} [eztv.re]`],
		['a site domain in front', `[ www.example.org ] - ${title}`],
		['a file extension', `${title}.mkv`],
		['a path to the file', `Movie (2024)/${title}.mkv`]
	])('sees through %s', (_label, variant) => {
		expect(isSameReleaseTitle(title, variant)).toBe(true);
		expect(isSameReleaseTitle(variant, title)).toBe(true);
	});

	it.each([
		['group', title, title.replace('GRP', 'GRP2')],
		['resolution', title, title.replace('1080p', '2160p')],
		['language', title, title.replace('German', 'French')],
		['source', title, title.replace('WEB-DL', 'WEBRip')],
		['year', title, title.replace('2024', '2023')],
		['revision', title, title.replace('1080p', 'PROPER.1080p')],
		['bracketed revision', title, `${title}[REPACK]`],
		['bracketed language', title, `${title}[Dubbed]`],
		['missing group', title, title.replace('-GRP', '')],
		['episode', 'Show.S01E01.1080p.WEB.h264-GRP', 'Show.S01E02.1080p.WEB.h264-GRP'],
		['episode and its pack', 'Show.S01E01.1080p.WEB.h264-GRP', 'Show.S01.1080p.WEB.h264-GRP'],
		['fansub group', '[GroupA] Show - 01 [1080p]', '[GroupB] Show - 01 [1080p]'],
		['bracketed quality', '[Group] Show - 01 [1080p]', '[Group] Show - 01 [720p]'],
		['bracketed audio', 'Show - 01 [AAC2.0]', 'Show - 01 [DDP5.1]'],
		['nothing left to compare', '[eztv.re]', '[rartv]']
	])('keeps releases apart that differ in: %s', (_label, a, b) => {
		expect(isSameReleaseTitle(a, b)).toBe(false);
	});
});
