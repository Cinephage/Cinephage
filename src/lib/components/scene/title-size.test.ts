import { describe, expect, it } from 'vitest';
import { titleSize } from './title-size.js';

describe('titleSize', () => {
	it('shrinks as the title gets longer', () => {
		const sizes = [
			'The Matrix',
			'Mad Max: Fury Road, again',
			'Harry Potter and the Goblet of Fire',
			'Dr. Strangelove or: How I Learned to Stop Worrying and Love the Bomb'
		].map((title) => titleSize(title).rem);
		expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
		expect(new Set(sizes).size).toBe(4);
	});

	it('counts the wide letters the heading font does not have', () => {
		expect(titleSize('千と千尋の神隠し物語集').rem).toBeLessThan(titleSize('Spirited Away').rem);
	});

	it('gives the longest word, except where a line can break anywhere', () => {
		expect(titleSize('Les Demoiselles de Rochefort').longestWord).toBe(11);
		expect(titleSize('Spider-Man').longestWord).toBe(6);
		expect(titleSize('機動戦士ガンダム逆襲のシャア').longestWord).toBe(9);
		expect(titleSize('').longestWord).toBe(1);
	});
});
