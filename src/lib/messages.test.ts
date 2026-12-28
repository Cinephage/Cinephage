import { globSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = join(process.cwd(), 'messages');
const read = (file: string): Record<string, string> =>
	JSON.parse(readFileSync(join(dir, file), 'utf8'));
const variables = (text: string) => (text.match(/\{[^}]*\}/g) ?? []).sort();

const english = read('en.json');
const translations = readdirSync(dir).filter((file) => file !== 'en.json');

it('shows every value that the code gives to a text', () => {
	const files = globSync('src/**/*.{svelte,ts}', { exclude: ['src/lib/paraglide/**'] });
	const ignored = files.flatMap((file) => {
		if (!statSync(file).isFile()) return [];
		return [...readFileSync(file, 'utf8').matchAll(/\bm\.(\w+)\(\s*\{(?!\s*\})/g)]
			.map(([, key]) => key)
			.filter((key) => key in english && variables(english[key]).length === 0)
			.map((key) => `${file}: ${key}`);
	});
	expect(ignored).toEqual([]);
});

describe.each(translations)('%s', (file) => {
	const texts = read(file);

	it('has no text that English does not have', () => {
		expect(Object.keys(texts).filter((key) => !(key in english))).toEqual([]);
	});

	it('uses the variables of the English texts', () => {
		const different = Object.keys(texts).filter(
			(key) => key in english && String(variables(texts[key])) !== String(variables(english[key]))
		);
		expect(different).toEqual([]);
	});
});
