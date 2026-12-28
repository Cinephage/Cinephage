import { describe, expect, it } from 'vitest';
import { foldedTitleWords, titleWords } from './title-words.js';

describe('titleWords', () => {
	it.each([
		['Lion King, The', ['lion', 'king', 'the']],
		['Café Lanterne', ['caf', 'lanterne']],
		['Café'.normalize('NFD'), ['cafe']],
		['№ 9½ Harbour²™ ª', ['9', 'harbour']],
		['Hawaiʻi \u2764\ufe0f 1\ufe0f\u20e3', ['hawai', 'i', '1']],
		['?!', []]
	])('reads of the Latin title %s only a-z and 0-9', (title, words) => {
		expect(titleWords(title)).toEqual(words);
	});

	it.each([
		['Russian', 'Тихий Берег (2002)', ['тихии', 'берег', '2002']],
		['Greek', 'Ήσυχη Ακτή', ['ησυχη', 'ακτη']],
		['Japanese', '静かな海「ガラス」', ['静かな海', 'ガラス']],
		['Chinese', '安静的海', ['安静的海']],
		['Korean', '조용한 바다', ['조용한', '바다']],
		['Arabic', 'البحر الهادئ', ['البحر', 'الهادئ']],
		['Hebrew', 'חוף שקט', ['חוף', 'שקט']],
		['Hindi', 'शांत किनारा', ['शांत', 'किनारा']],
		['Thai', 'ทะเลเงียบ', ['ทะเลเงียบ']]
	])('keeps %s words whole', (_script, title, words) => {
		expect(titleWords(title)).toEqual(words);
		expect(titleWords(title.normalize('NFD'))).toEqual(words);
	});

	it('takes the common spellings of one word as the same', () => {
		expect(titleWords('Ёлка')).toEqual(titleWords('елка'));
		expect(titleWords('ｶﾞﾗｽ')).toEqual(titleWords('ガラス'));
	});
});

describe('foldedTitleWords', () => {
	it.each([
		['Café', ['cafe']],
		['Harbour™ № 5 ½', ['harbour', 'o', '5', '1', '2']],
		['Тихий Café', ['тихии', 'cafe']],
		['ガラス', ['ガラス']]
	])('reads %s without accents', (title, words) => {
		expect(foldedTitleWords(title)).toEqual(words);
	});
});
