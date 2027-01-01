import { describe, expect, it } from 'vitest';
import { isArrCompatPath, isCalledByArrCompat } from './key-scope.js';

describe('key scope of the Radarr/Sonarr layer', () => {
	it('is the layer itself', () => {
		expect(isArrCompatPath('/api/radarr/api/v3/movie')).toBe(true);
		expect(isArrCompatPath('/api/sonarr/ping')).toBe(true);
		expect(isArrCompatPath('/api/prowlarr/1/download')).toBe(true);
		expect(isArrCompatPath('/api/indexers/prowlarr/')).toBe(false);
		expect(isArrCompatPath('/api/radarrs/x')).toBe(false);
		expect(isArrCompatPath('/api/settings/radarr/')).toBe(false);
	});

	it.each([
		'/api/library/movies',
		'/api/library/movies/batch',
		'/api/library/episodes/e1/files/f1',
		'/api/library/seasons/s1',
		'/api/queue/history/h1/blocklist',
		'/api/search',
		'/api/download/grab',
		'/api/settings/blocklist'
	])('lets the layer call %s', (path) => expect(isCalledByArrCompat(path)).toBe(true));

	it.each([
		'/api/settings',
		'/api/settings/system/api-keys',
		'/api/settings/blocklist/../system/api-keys',
		'/api/library/moviesx',
		'/api/users',
		'/api/search/x',
		'/x/api/search'
	])('does not let it call %s', (path) => expect(isCalledByArrCompat(path)).toBe(false));
});
