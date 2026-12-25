import { describe, expect, it } from 'vitest';
import { isAlbumPartiallyMonitored } from '#lib/components/music/music-card.js';

const tracks = (...flags: boolean[]) => flags.map((monitored) => ({ monitored }));

describe('isAlbumPartiallyMonitored', () => {
	it('is partial only when some of a monitored album is unmonitored', () => {
		expect(isAlbumPartiallyMonitored({ monitored: true, tracks: tracks(true, false) })).toBe(true);
		expect(isAlbumPartiallyMonitored({ monitored: true, tracks: tracks(true, true) })).toBe(false);
		expect(isAlbumPartiallyMonitored({ monitored: true, tracks: tracks(false, false) })).toBe(
			false
		);
		expect(isAlbumPartiallyMonitored({ monitored: false, tracks: tracks(true, false) })).toBe(
			false
		);
	});
});
