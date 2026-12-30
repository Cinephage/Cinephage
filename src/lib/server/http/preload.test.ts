import { describe, expect, it } from 'vitest';
import { shouldPreload } from './preload.js';

const font = (name: string) => ({ type: 'font', path: `/_app/immutable/assets/${name}` });

describe('shouldPreload', () => {
	it('asks early for the upright Latin fonts only', () => {
		expect(shouldPreload(font('sofia-sans-latin-wght-normal.BGkb8aGa.woff2'))).toBe(true);
		expect(shouldPreload(font('sofia-sans-extra-condensed-latin-wght-normal.Ba.woff2'))).toBe(true);
		expect(shouldPreload(font('sofia-sans-latin-ext-wght-normal.CDBsgwbA.woff2'))).toBe(false);
		expect(shouldPreload(font('sofia-sans-cyrillic-wght-normal.wQEKphRH.woff2'))).toBe(false);
		expect(shouldPreload(font('sofia-sans-latin-wght-italic.CKuj0jYo.woff2'))).toBe(false);
	});

	it('leaves scripts out and keeps style sheets', () => {
		expect(shouldPreload({ type: 'js', path: '/_app/immutable/entry/start.js' })).toBe(false);
		expect(shouldPreload({ type: 'css', path: '/_app/immutable/assets/0.css' })).toBe(true);
	});
});
