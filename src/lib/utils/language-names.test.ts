import { beforeEach, describe, expect, it, vi } from 'vitest';

const locale = vi.hoisted(() => ({ current: 'en' }));
vi.mock('#lib/paraglide/runtime.js', () => ({ getLocale: () => locale.current }));

const { localLanguageName, localLanguageOptions, localOptions } = await import('./language-names');

describe('names in the language of the interface', () => {
	beforeEach(() => {
		locale.current = 'en';
	});

	it('keeps the names of the registry in English', () => {
		expect(localLanguageName('pt-BR')).toBe('Portuguese (Brazil)');
		expect(localLanguageOptions()[0]).toEqual({ code: 'en', name: 'English' });
	});

	it('names a language that the registry does not have', () => {
		expect(localLanguageName('zu')).toBe('Zulu');
	});

	it.each([
		['de', 'Französisch', 'Portugiesisch (Brasilien)'],
		['fr', 'Français', 'Portugais (Brésil)'],
		['es', 'Francés', 'Portugués (Brasil)'],
		['ru', 'Французский', 'Португальский (Бразилия)']
	])('names languages in %s', (current, french, brazilian) => {
		locale.current = current;

		expect(localLanguageName('fr')).toBe(french);
		expect(localLanguageName('pt-BR')).toBe(brazilian);
	});

	it('shows something for a code that no one knows', () => {
		locale.current = 'de';

		expect(localLanguageName('xx')).toBe(localLanguageName('XX'));
		expect(localLanguageName('not a code')).toBe('NOT A CODE');
	});

	it('names countries and puts them back in alphabetical order', () => {
		const countries = [
			{ code: 'DE', name: 'Germany' },
			{ code: 'ES', name: 'Spain' },
			{ code: 'US', name: 'United States of America' }
		];
		expect(localOptions('region', countries)).toEqual(countries);

		locale.current = 'es';
		expect(localOptions('region', countries).map(({ name }) => name)).toEqual([
			'Alemania',
			'España',
			'Estados Unidos'
		]);
	});
});
