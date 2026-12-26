import { describe, expect, it } from 'vitest';
import { readTmdbKey } from './tmdb-key.js';

const KEY = '0123456789abcdef0123456789abcdef';
const tokenOf = (payload: string) =>
	`eyJhbGciOiJIUzI1NiJ9.${Buffer.from(payload).toString('base64url')}.c2ln_-bmF0dXJl`;

describe('readTmdbKey', () => {
	it('takes the short key, with the spaces of a careless copy', () => {
		expect(readTmdbKey(` ${KEY}\n`)).toBe(KEY);
	});

	it('finds the short key in the access token', () => {
		expect(readTmdbKey(tokenOf(JSON.stringify({ aud: KEY, sub: 'é', version: 1 })))).toBe(KEY);
	});

	it.each(['', 'not a key', 'a.b.c', tokenOf('{}'), tokenOf('nothing')])(
		'leaves %j for the check to refuse',
		(text) => expect(readTmdbKey(text)).toBe(text)
	);
});
