import { describe, expect, it } from 'vitest';
import { albumSavePath } from './save-path.js';

describe('album save path without a category', () => {
	it.each([
		['/', '/'],
		['//', '/'],
		['/downloads', '/downloads'],
		['/downloads/', '/downloads'],
		['/downloads//', '/downloads'],
		['D:/', 'D:/'],
		['D://', 'D:/'],
		['D:\\', 'D:\\'],
		['D:', 'D:'],
		['D:/Downloads', 'D:/Downloads'],
		['D:/Downloads/', 'D:/Downloads'],
		['D:\\Downloads\\', 'D:\\Downloads\\'],
		['//server/share', '//server/share'],
		['//server/share/', '//server/share/'],
		['\\\\server\\share', '\\\\server\\share'],
		['\\\\server\\share\\', '\\\\server\\share\\'],
		['//server/share/music/', '//server/share/music']
	])('keeps %s as the folder %s', (remote, folder) => {
		expect(albumSavePath(remote, '')).toBe(folder);
	});

	it.each([null, undefined, ''])('leaves the folder to the client for %s', (remote) => {
		expect(albumSavePath(remote, '')).toBeUndefined();
	});
});

describe('album save path with a category (as before)', () => {
	it.each([
		['/downloads/', '/downloads/music'],
		['D:/', 'D:/music'],
		['/', undefined],
		[null, undefined]
	])('turns %s into %s', (remote, folder) => {
		expect(albumSavePath(remote, 'music')).toBe(folder);
	});
});
