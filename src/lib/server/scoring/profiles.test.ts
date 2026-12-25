import { describe, it, expect } from 'vitest';
import { DEFAULT_PROFILES } from './profiles';

describe('Built-in profile defaults', () => {
	it('ship with upgrades off, except Streamer whose purpose is replacing files with streams', () => {
		for (const profile of DEFAULT_PROFILES) {
			expect(profile.upgradesAllowed, profile.id).toBe(profile.id === 'streamer');
		}
	});
});
