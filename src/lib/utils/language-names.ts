/** Names of languages and countries in the language of the interface. */

import { getLocale } from '#lib/paraglide/runtime.js';
import {
	ALL_LANGUAGE_OPTIONS,
	LANGUAGE_CODE_TO_NAME,
	getLanguageName
} from '#lib/shared/languages.js';

const displayNames = new Map<string, Intl.DisplayNames>();

function nameOf(type: 'language' | 'region', code: string): string | undefined {
	const locale = getLocale();
	const key = `${type} ${locale}`;
	let names = displayNames.get(key);
	if (!names) {
		names = new Intl.DisplayNames([locale], {
			type,
			languageDisplay: 'standard',
			fallback: 'none'
		});
		displayNames.set(key, names);
	}
	try {
		const name = names.of(code);
		// Many languages write these names in lower case; here they are labels.
		return name && name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
	} catch {
		return undefined;
	}
}

export function localLanguageName(code: string): string {
	const registered = getLocale() === 'en' ? LANGUAGE_CODE_TO_NAME.get(code) : undefined;
	return registered ?? nameOf('language', code) ?? getLanguageName(code);
}

/** The languages to choose from, in the order of the registry. */
export function localLanguageOptions(): { code: string; name: string }[] {
	return ALL_LANGUAGE_OPTIONS.map(({ code }) => ({ code, name: localLanguageName(code) }));
}

/** The same languages or countries with their local names, in the order of these. */
export function localOptions(
	type: 'language' | 'region',
	options: readonly { code: string; name: string }[]
): { code: string; name: string }[] {
	const locale = getLocale();
	return options
		.map(({ code, name }) => ({
			code,
			name: locale === 'en' ? name : (nameOf(type, code) ?? name)
		}))
		.sort((a, b) => a.name.localeCompare(b.name, locale));
}
