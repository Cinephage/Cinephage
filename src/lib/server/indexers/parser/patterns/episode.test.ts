/**
 * Episode Pattern Tests
 *
 * Unit coverage for extractEpisode / extractTitleBeforeEpisode, including
 * regressions from issue #513:
 *  - Bracketed season/episode notation: "Breaking Bad - [3x13] - Full Measure"
 *  - Same-season ranges with loose separators: "Lost s01e25 - s01e26 - ..."
 */
import { describe, it, expect } from 'vitest';
import { extractEpisode, extractTitleBeforeEpisode } from './episode.js';

describe('episode patterns (#513 regressions)', () => {
	it('parses bracketed NxNN notation: "[3x13]"', () => {
		const match = extractEpisode('Breaking Bad - [3x13] - Full Measure');
		expect(match).not.toBeNull();
		expect(match!.info.season).toBe(3);
		expect(match!.info.episodes).toEqual([13]);
	});

	it('derives clean title before bracketed notation', () => {
		const title = extractTitleBeforeEpisode('Breaking Bad - [3x13] - Full Measure');
		expect(title).toBe('Breaking Bad');
	});

	it('parses bracketed SxxExx notation: "[S03E13]"', () => {
		const match = extractEpisode('Show Name [S03E13]');
		expect(match).not.toBeNull();
		expect(match!.info.season).toBe(3);
		expect(match!.info.episodes).toEqual([13]);
	});

	it('parses a parenthesised SxxExx that follows an absolute episode number', () => {
		// 9volt: "[9volt] Sousou no Frieren - 29 (S02E01) (Dual Audio) ...".
		// The closing parenthesis failed the trailing lookahead, so the title
		// fell through to the anime absolute pattern and reported 29 instead
		// of season 2 episode 1.
		const match = extractEpisode(
			'[9volt] Sousou no Frieren - 29 (S02E01) (Dual Audio) (WEB 1080p HEVC EAC-3) [E15A4F27]'
		);
		expect(match).not.toBeNull();
		expect(match!.info.season).toBe(2);
		expect(match!.info.episodes).toEqual([1]);
		expect(match!.info.absoluteEpisode).toBeUndefined();
	});

	it('parses same-season range with loose separators: "s01e25 - s01e26"', () => {
		const match = extractEpisode('Lost s01e25 - s01e26 - Exodus Parts 2 and 3');
		expect(match).not.toBeNull();
		expect(match!.info.season).toBe(1);
		expect(match!.info.episodes).toEqual([25, 26]);
		expect(match!.info.isSeasonPack).toBe(false);
	});

	it('does not treat same-season double-notation as a multi-season pack', () => {
		const match = extractEpisode('Show s01e01 - s01e02');
		expect(match?.info.seasons).toBeUndefined();
	});

	it('keeps genuine cross-season ranges intact: "S01E01-S08E99"', () => {
		const match = extractEpisode('Show S01E01-S08E99');
		expect(match?.info.seasons).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
	});

	it('reads SxxxNNN, the 1x05 form with the season S kept', () => {
		const name =
			'Dragon Quest - Dai no Daibouken (2020) - S01x001 (E001) - WEBrip 1080p - X265_AC3 - MULTI';
		const match = extractEpisode(name);
		expect(match?.info.season).toBe(1);
		expect(match?.info.episodes).toEqual([1]);
		expect(match?.info.isSeasonPack).toBe(false);
		expect(extractTitleBeforeEpisode(name)).toBe('Dragon Quest - Dai no Daibouken (2020)');

		for (const [title, season, episode] of [
			['Show S01x100 (E100) 1080p', 1, 100],
			['Show.s02x05.720p', 2, 5],
			['Show [S03x13]', 3, 13],
			['Show - S01x07v2 - Title', 1, 7]
		] as const) {
			const info = extractEpisode(title)?.info;
			expect(info?.season, title).toBe(season);
			expect(info?.episodes, title).toEqual([episode]);
		}
	});

	it('does not read a codec glued to a season as an episode', () => {
		for (const title of ['Show.S01x264-GRP', 'Show.S01x265.1080p']) {
			expect(extractEpisode(title)?.info.episodes, title).toBeUndefined();
		}
	});

	it('recovers the title when it is preceded by a leading episode marker', () => {
		// Some trackers front-load episode info ("Season 2 Episode 4 - Show
		// Name - S02E04"), leaving nothing before the marker for the normal
		// "slice before earliest match" path to use as a title.
		const title = extractTitleBeforeEpisode('Season 2 Episode 4 - Mob Land - S2E4 - 2026');
		expect(title).toBe('Mob Land');
	});

	it('falls back to the full remainder when no second episode marker follows a leading one', () => {
		const title = extractTitleBeforeEpisode('Season 2 Episode 4 - Mob Land');
		expect(title).toBe('Mob Land');
	});
});
