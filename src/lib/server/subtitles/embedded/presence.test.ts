import { describe, expect, it } from 'vitest';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import type { SubtitleStreamFacts } from '#lib/types/playback.js';
import { embeddedFlags, embeddedSubtitlesOf } from './presence.js';

const polish: SubtitleRequirement = { tag: 'pl', variant: 'regular', accessibility: 'any' };

function track(facts: Partial<SubtitleStreamFacts>): SubtitleStreamFacts {
	return { index: 2, codec: 'subrip', default: false, forced: false, ...facts };
}

function file(...tracks: Partial<SubtitleStreamFacts>[]) {
	return {
		mediaInfo: {
			subtitleLanguages: tracks.map((t) => t.language ?? ''),
			streams: { container: 'mkv' as const, video: null, audio: [], subtitle: tracks.map(track) }
		}
	};
}

describe('embeddedFlags', () => {
	it('matches a raw ISO 639-2 track language against the wanted language', () => {
		expect(embeddedFlags([polish], [file({ language: 'pol' }, { language: 'eng' })])).toEqual([
			true
		]);
		expect(embeddedFlags([polish], [file({ language: 'eng' })])).toEqual([false]);
	});

	it('does not take a forced track for a full one, flagged or only named so', () => {
		expect(embeddedFlags([polish], [file({ language: 'pol', forced: true })])).toEqual([false]);
		expect(embeddedFlags([polish], [file({ language: 'pol', title: 'Polish Forced' })])).toEqual([
			false
		]);
		expect(
			embeddedFlags([{ ...polish, variant: 'forced' }], [file({ language: 'pol', forced: true })])
		).toEqual([true]);
	});

	it('reads hearing-impaired tracks from the flag or the title', () => {
		const requireHi = { ...polish, accessibility: 'require-hi' as const };
		const excludeHi = { ...polish, accessibility: 'exclude-hi' as const };
		for (const sdh of [{ hearingImpaired: true }, { title: 'Polish SDH' }]) {
			expect(embeddedFlags([requireHi, excludeHi], [file({ language: 'pol', ...sdh })])).toEqual([
				true,
				false
			]);
		}
	});

	it('ignores commentary tracks and tracks without a language', () => {
		expect(embeddedFlags([polish], [file({ language: 'pol', title: 'Commentary' })])).toEqual([
			false
		]);
		expect(embeddedFlags([polish], [file({ title: 'Polski' })])).toEqual([false]);
	});

	it('needs the track in every file of the item, placeholders aside', () => {
		const withTrack = file({ language: 'pol' });
		const without = file({ language: 'eng' });
		expect(embeddedFlags([polish], [withTrack, without])).toEqual([false]);
		expect(embeddedFlags([polish], [withTrack, withTrack])).toEqual([true]);
		expect(embeddedFlags([polish], [withTrack, { mediaInfo: null, isPlaceholder: true }])).toEqual([
			true
		]);
		expect(embeddedFlags([polish], [])).toEqual([false]);
	});

	it('falls back to the language list for files probed before the track inventory', () => {
		expect(embeddedFlags([polish], [{ mediaInfo: { subtitleLanguages: ['pol'] } }])).toEqual([
			true
		]);
		expect(embeddedSubtitlesOf(null)).toEqual([]);
	});
});
