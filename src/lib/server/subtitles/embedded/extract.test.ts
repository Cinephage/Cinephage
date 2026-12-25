import { describe, expect, it } from 'vitest';

import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import type { EmbeddedSubtitleTrack } from '../sync/embedded-tracks.js';
import { buildSrt, candidateTracks, minimumCues } from './extract.js';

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
	it('keeps the full tracks of the language, text before image', () => {
		const tracks = [
			track({ index: 5, forced: true }),
			track({ index: 7, codec: 'hdmv_pgs_subtitle', kind: 'image' }),
			track({ index: 6 }),
			track({ index: 9, language: 'en' }),
			track({ index: 10, commentary: true })
		];

		expect(candidateTracks(tracks, fr, both).map((t) => t.index)).toEqual([6, 7]);
	});

	it('honours the switches and skips image codecs it cannot read', () => {
		const tracks = [
			track({ index: 3 }),
			track({ index: 4, codec: 'hdmv_pgs_subtitle', kind: 'image' }),
			track({ index: 5, codec: 'dvd_subtitle', kind: 'image' }),
			track({ index: 6, codec: 'dvb_subtitle', kind: 'image' })
		];

		expect(
			candidateTracks(tracks, fr, { allowText: false, allowImage: true }).map((t) => t.index)
		).toEqual([4, 5]);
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

describe('buildSrt', () => {
	const bitmap = { width: 10, height: 40, ink: new Uint8Array(400) };

	it('numbers the cues with text and keeps top cues at the top', () => {
		const cues = [
			{ startMs: 1_000, endMs: 2_500, bitmap, y: 950, frameHeight: 1080 },
			{ startMs: 3_000, endMs: 4_000, bitmap, y: 900, frameHeight: 1080 },
			{ startMs: 3_661_001, endMs: 3_662_000, bitmap, y: 60, frameHeight: 1080 }
		];

		expect(buildSrt(cues, ['Bonjour.', '', 'Paris, 1990'])).toBe(
			'1\n00:00:01,000 --> 00:00:02,500\nBonjour.\n\n' +
				'2\n01:01:01,001 --> 01:01:02,000\n{\\an8}Paris, 1990\n'
		);
	});
});
