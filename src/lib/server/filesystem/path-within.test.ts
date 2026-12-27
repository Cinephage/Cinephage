import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSamePath, relativeWithin } from './path-within.js';

const root = resolve('/media/movies');

describe('isSamePath', () => {
	const recorded = join('Season 01', 'Show S01E01.mkv');

	it('compares names, not spellings of the folder', () => {
		expect(isSamePath(recorded, join('Season 01', '.', 'Show S01E01.mkv'))).toBe(true);
		expect(isSamePath(recorded, join('Season 01', 'Show S01E02.mkv'))).toBe(false);
	});

	it('follows the platform on case and on the other separator', () => {
		const isWindows = process.platform === 'win32';
		expect(isSamePath(recorded, recorded.toUpperCase())).toBe(isWindows);
		expect(isSamePath('Season 01/Show S01E01.mkv', 'Season 01\\Show S01E01.mkv')).toBe(isWindows);
	});
});

describe('relativeWithin', () => {
	it('gives the path below the folder', () => {
		expect(relativeWithin(root, join(root, 'A', 'Alien.mkv'))).toBe(join('A', 'Alien.mkv'));
	});

	it('refuses the folder itself, its parent and a sibling with the same start', () => {
		expect(relativeWithin(root, root)).toBeNull();
		expect(relativeWithin(root, resolve('/media'))).toBeNull();
		expect(relativeWithin(root, resolve('/media/movies-4k/Alien.mkv'))).toBeNull();
	});

	it('accepts a name that starts with two dots', () => {
		expect(relativeWithin(root, join(root, '..extras'))).toBe('..extras');
	});

	it('works below a filesystem root', () => {
		expect(relativeWithin(resolve('/'), resolve('/movies'))).toBe('movies');
	});
});
