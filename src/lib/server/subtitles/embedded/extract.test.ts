import { describe, expect, it } from 'vitest';

import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import type { EmbeddedSubtitleTrack } from '../sync/embedded-tracks.js';
import { candidateTracks, minimumCues } from './extract.js';

function track(over: Partial<EmbeddedSubtitleTrack> & { index: number }): EmbeddedSubtitleTrack {
	return {
		codec: 'subrip',
		kind: 'text',
		language: 'fr',
		forced: false,
		hearingImpaired: false,
		commentary: false,
		...over
	};
}

const fr: SubtitleRequirement = { tag: 'fr', variant: 'regular', accessibility: 'any' };
const both = { allowText: true, allowImage: true };

describe('candidateTracks', () => {
	it('keeps the full text tracks of the language', () => {
		const tracks = [
			track({ index: 5, forced: true }),
			track({ index: 7, codec: 'hdmv_pgs_subtitle', kind: 'image' }),
			track({ index: 6 }),
			track({ index: 9, language: 'en' }),
			track({ index: 10, commentary: true })
		];

		expect(candidateTracks(tracks, fr, both).map((t) => t.index)).toEqual([6]);
	});

	it('honours the switch and leaves image tracks alone', () => {
		const tracks = [
			track({ index: 3 }),
			track({ index: 4, codec: 'hdmv_pgs_subtitle', kind: 'image' }),
			track({ index: 5, codec: 'dvd_subtitle', kind: 'image' })
		];

		expect(candidateTracks(tracks, fr, { allowText: false, allowImage: true })).toEqual([]);
		expect(
			candidateTracks(tracks, fr, { allowText: true, allowImage: false }).map((t) => t.index)
		).toEqual([3]);
	});

	it('follows the hearing-impaired preference', () => {
		const tracks = [track({ index: 3, hearingImpaired: true }), track({ index: 4 })];

		expect(candidateTracks(tracks, fr, both).map((t) => t.index)).toEqual([4, 3]);
		expect(
			candidateTracks(tracks, { ...fr, accessibility: 'prefer-hi' }, both).map((t) => t.index)
		).toEqual([3, 4]);
		expect(
			candidateTracks(tracks, { ...fr, accessibility: 'exclude-hi' }, both).map((t) => t.index)
		).toEqual([4]);
	});

	it('gives a forced requirement only forced tracks', () => {
		const tracks = [track({ index: 3 }), track({ index: 4, forced: true })];

		expect(candidateTracks(tracks, { ...fr, variant: 'forced' }, both).map((t) => t.index)).toEqual(
			[4]
		);
	});
});

describe('minimumCues', () => {
	it('asks a full track for cues in proportion to the video', () => {
		expect(minimumCues(false, null)).toBe(30);
		expect(minimumCues(false, 24 * 60)).toBe(36);
		expect(minimumCues(false, 120 * 60)).toBe(180);
		expect(minimumCues(true, 120 * 60)).toBe(1);
	});
});
