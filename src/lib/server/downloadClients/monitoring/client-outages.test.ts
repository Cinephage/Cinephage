import { describe, expect, it } from 'vitest';
import { ClientOutages } from './client-outages.js';

describe('ClientOutages', () => {
	it('reports an outage once while the client keeps failing the same way', () => {
		const outages = new ClientOutages();
		expect(outages.failed('a', 'fetch failed')).toBe(true);
		expect(outages.failed('a', 'fetch failed')).toBe(false);
		expect(outages.failed('b', 'fetch failed')).toBe(true);
	});

	it('reports again when the client fails for another reason', () => {
		const outages = new ClientOutages();
		outages.failed('a', 'fetch failed', 1000);
		expect(outages.failed('a', 'Login refused', 2000)).toBe(true);
		expect(outages.recovered('a', 5000)).toBe(4000);
	});

	it('reports the next outage after a recovery', () => {
		const outages = new ClientOutages();
		expect(outages.recovered('a')).toBeNull();
		outages.failed('a', 'fetch failed', 1000);
		expect(outages.recovered('a', 4000)).toBe(3000);
		expect(outages.recovered('a')).toBeNull();
		expect(outages.failed('a', 'fetch failed')).toBe(true);
	});

	it('forgets clients that are no longer enabled', () => {
		const outages = new ClientOutages();
		outages.failed('a', 'fetch failed');
		outages.failed('b', 'fetch failed');
		outages.keepOnly(['b']);
		expect(outages.failed('a', 'fetch failed')).toBe(true);
		expect(outages.failed('b', 'fetch failed')).toBe(false);
	});
});
