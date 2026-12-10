import { describe, expect, it } from 'vitest';

import { cleanOcrText, splitPages, tesseractLanguageFor } from './ocr.js';

describe('tesseractLanguageFor', () => {
	it('maps subtitle languages to Tesseract models', () => {
		expect(tesseractLanguageFor('fr')).toBe('fra');
		expect(tesseractLanguageFor('fre')).toBe('fra');
		expect(tesseractLanguageFor('en-US')).toBe('eng');
		expect(tesseractLanguageFor('zh-Hant')).toBe('chi_tra');
		expect(tesseractLanguageFor('zh-CN')).toBe('chi_sim');
		expect(tesseractLanguageFor('und')).toBeNull();
	});
});

describe('splitPages', () => {
	it('splits on form feeds with or without a trailing one', () => {
		expect(splitPages('a\fb\f', 2)).toEqual(['a', 'b']);
		expect(splitPages('a\fb', 2)).toEqual(['a', 'b']);
		expect(splitPages('\fb', 2)).toEqual(['', 'b']);
	});

	it('refuses a page count that does not match the images', () => {
		expect(() => splitPages('a\fb\fc', 2)).toThrow(/3 pages for 2 images/);
	});
});

describe('cleanOcrText', () => {
	it('reads a pipe as a capital i at the start of a word and an l inside one', () => {
		expect(cleanOcrText('|t is he|lo', 'en')).toBe('It is hello');
	});

	it('fixes the French "Il" and "l\'" misreads', () => {
		expect(cleanOcrText("II y a I'homme.\nIIs sont là.", 'fr')).toBe(
			"Il y a l'homme.\nIls sont là."
		);
	});

	it('fixes the English lone pronoun', () => {
		expect(cleanOcrText("l think l'm late.", 'en')).toBe("I think I'm late.");
		expect(cleanOcrText("I'm...l'm sorry. ...|t's late, all.", 'en')).toBe(
			"I'm...I'm sorry. ...It's late, all."
		);
		expect(cleanOcrText("'l know,' she said.", 'en')).toBe("'I know,' she said.");
	});

	it('normalizes quotes and dashes and drops lines with no letter', () => {
		expect(cleanOcrText('— C’est « ok »\n. ,\n  ', 'fr')).toBe("- C'est « ok »");
	});

	it('leaves other languages to the generic fixes only', () => {
		expect(cleanOcrText('II l', 'de')).toBe('II l');
	});
});
