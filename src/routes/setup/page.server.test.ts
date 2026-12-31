import { describe, expect, it } from 'vitest';
import { load } from './+page.server.js';

function open(jar: Map<string, string>) {
	return load({
		url: new URL('http://localhost:3000/setup'),
		cookies: {
			get: (name: string) => jar.get(name),
			set: (name: string, value: string) => void jar.set(name, value),
			delete: (name: string) => void jar.delete(name)
		}
	} as unknown as Parameters<typeof load>[0]);
}

describe('language of a new install', () => {
	it('forgets the language of an earlier install, then keeps the one picked here', () => {
		const jar = new Map([['PARAGLIDE_LOCALE', 'en']]);
		expect(() => open(jar)).toThrow(expect.objectContaining({ status: 302, location: '/setup' }));
		expect(jar.has('PARAGLIDE_LOCALE')).toBe(false);

		jar.set('PARAGLIDE_LOCALE', 'de');
		expect(open(jar)).toHaveProperty('version');
		expect(jar.get('PARAGLIDE_LOCALE')).toBe('de');
	});

	it('opens at once in a browser without a language', () => {
		expect(open(new Map())).toHaveProperty('version');
	});
});
