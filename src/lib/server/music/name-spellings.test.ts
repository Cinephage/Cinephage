import { describe, expect, it } from 'vitest';
import { compareSpellings, foldLetters, plainSpelling } from './name-spellings.js';

describe('foldLetters', () => {
	it('lowercases and strips accents, composed or decomposed', () => {
		expect(foldLetters('Søren CAFÉ')).toBe('soren cafe');
		expect(foldLetters('Café'.normalize('NFD'))).toBe('cafe');
	});

	it('leaves symbols as they are, so the filters after it treat them as before', () => {
		expect(foldLetters('№ 9½ Harbour²™ ª')).toBe('№ 9½ harbour²™ ª');
	});
});

describe('plainSpelling', () => {
	it.each([
		['Zoë Märkel Éclats', 'zoe markel eclats'],
		['Zoë'.normalize('NFD'), 'zoe'],
		['Søren Straße', 'soren strasse'],
		['ØLNA', 'olna'],
		['Zoë Край ガ', 'zoe Край ガ']
	])('writes the Latin letters of %s plain', (name, plain) => {
		expect(plainSpelling(name)).toBe(plain);
	});

	it.each([
		'Glass Harbour',
		'Gl!ss № 9½²™',
		'Край',
		'ガラス'.normalize('NFD'),
		'하늘'.normalize('NFD')
	])('has no second spelling for %s', (name) => {
		expect(plainSpelling(name)).toBeNull();
	});
});

describe('compareSpellings', () => {
	it('compares only as written when neither side has a special letter', () => {
		expect(compareSpellings('Glass Harbour™', 'Glass.Harbour-2020')).toEqual([
			['Glass Harbour™', 'Glass.Harbour-2020']
		]);
	});

	it('adds the unaccented and the two-letter spelling', () => {
		expect(compareSpellings('Für', 'Fuer'.normalize('NFD'))).toEqual([
			['Für', 'Fuer'],
			['fur', 'fuer'],
			['fuer', 'fuer']
		]);
	});

	it('writes two letters for a decomposed name as well', () => {
		expect(compareSpellings('Für'.normalize('NFD'), 'Fuer')).toContainEqual(['fuer', 'fuer']);
	});
});
