import { describe, expect, it } from 'vitest';
import { isSameOrWithin, pathWithin } from './path-within.js';

describe('pathWithin', () => {
	it('gives the path below the folder', () => {
		expect(pathWithin('/movies', '/movies/Alien (1979)')).toBe('Alien (1979)');
		expect(pathWithin('/movies/', '/movies-4k/Alien (1979)')).toBeNull();
		expect(pathWithin('/movies', '/movies')).toBeNull();
	});

	it('reads Windows separators only in Windows paths', () => {
		expect(pathWithin('C:\\Movies\\', 'C:\\Movies\\A\\Alien')).toBe('A/Alien');
		expect(pathWithin('D:\\', 'D:\\Alien')).toBe('Alien');
		expect(pathWithin('/movies', '/movies/A\\B')).toBe('A\\B');
	});
});

describe('isSameOrWithin', () => {
	it('matches both spellings of a Windows path', () => {
		expect(isSameOrWithin('D:/downloads/Alien', 'D:\\downloads\\Alien')).toBe(true);
		expect(isSameOrWithin('D:/downloads/Alien', 'D:\\downloads\\Alien\\a.mkv')).toBe(true);
		expect(isSameOrWithin('D:/downloads/Alien', 'D:\\downloads\\Aliens\\a.mkv')).toBe(false);
	});
});
