import { describe, expect, it } from 'vitest';
import { resolveAdvertisedPlexStreamLimit } from './stream-limits.js';

describe('resolveAdvertisedPlexStreamLimit', () => {
	it('uses the lowest provider limit Plex must respect', () => {
		expect(resolveAdvertisedPlexStreamLimit([2, 1])).toBe(1);
	});

	it('uses the default when there are no enabled accounts', () => {
		expect(resolveAdvertisedPlexStreamLimit([])).toBe(2);
	});
});
