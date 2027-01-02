import { describe, expect, it } from 'vitest';
import { isStudioRelease } from './release-kinds.js';
import type { MusicReleaseGroup } from './types.js';

function group(overrides: Partial<MusicReleaseGroup>): MusicReleaseGroup {
	return {
		mbid: 'group-1',
		title: 'A Release',
		primaryType: 'Album',
		secondaryTypes: [],
		artist: { mbid: 'artist-1', name: 'An Artist' },
		...overrides
	};
}

describe('isStudioRelease', () => {
	it('keeps studio albums and EPs', () => {
		expect(isStudioRelease(group({ primaryType: 'Album' }))).toBe(true);
		expect(isStudioRelease(group({ primaryType: 'EP' }))).toBe(true);
		expect(isStudioRelease(group({ primaryType: null }))).toBe(true);
	});

	it('drops singles, live, compilation, remix, demo, interview and soundtrack releases', () => {
		expect(isStudioRelease(group({ primaryType: 'Single' }))).toBe(false);
		for (const secondary of ['Live', 'Compilation', 'Remix', 'Demo', 'Interview', 'Soundtrack']) {
			expect(isStudioRelease(group({ secondaryTypes: [secondary] }))).toBe(false);
		}
		expect(isStudioRelease(group({ primaryType: 'EP', secondaryTypes: ['Live'] }))).toBe(false);
	});
});
