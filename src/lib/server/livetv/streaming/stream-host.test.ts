import { expect, it } from 'vitest';
import { streamHost } from './stream-host';

it('leaves the account of the viewer out', () => {
	expect(streamHost('http://tv.example:8080/live/user/pass/12.ts')).toBe('tv.example:8080');
	expect(streamHost('http://user:pass@tv.example/12.ts?token=secret')).toBe('tv.example');
	expect(streamHost('user/pass')).toBe('invalid URL');
});
