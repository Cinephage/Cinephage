import { describe, expect, it } from 'vitest';
import { musicScopeFromParam, musicScopeParam } from './library-scope.js';

const main = { id: 'lib-main', slug: 'music', isDefault: true };
const custom = { id: 'lib-rnb', slug: 'r-b', isDefault: false };

describe('music library scope', () => {
	it('spans everything while there is only one library', () => {
		expect(musicScopeFromParam(null, [main])).toBe('all');
	});

	it('shows the default library, or the one named, once there are custom ones', () => {
		expect(musicScopeFromParam(null, [main, custom])).toBe('lib-main');
		expect(musicScopeFromParam('r-b', [main, custom])).toBe('lib-rnb');
		expect(musicScopeFromParam('all', [main, custom])).toBe('all');
		expect(musicScopeFromParam('gone', [main, custom])).toBe('lib-main');
	});

	it('leaves the URL bare for the default scope', () => {
		expect(musicScopeParam('lib-main', [main, custom])).toBeNull();
		expect(musicScopeParam('lib-rnb', [main, custom])).toBe('r-b');
		expect(musicScopeParam('all', [main, custom])).toBe('all');
	});
});
