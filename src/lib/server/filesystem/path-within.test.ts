import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { relativeWithin } from './path-within.js';

const root = resolve('/media/movies');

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
