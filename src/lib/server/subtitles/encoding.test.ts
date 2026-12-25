import { describe, expect, it } from 'vitest';
import { decodeSubtitleText, subtitleBytesToUtf8 } from './encoding.js';

const FRENCH = 'Il faut le façonner, c’est déjà ça.';
const cp1252 = (text: string) =>
	Buffer.from(Uint8Array.from([...text], (ch) => (ch === '’' ? 0x92 : ch.charCodeAt(0))));

describe('decodeSubtitleText', () => {
	it('reads UTF-8 as UTF-8', () => {
		expect(decodeSubtitleText(Buffer.from(FRENCH, 'utf-8'))).toEqual({
			text: FRENCH,
			encoding: 'utf-8'
		});
	});

	it('reads Windows-1252 without replacement characters', () => {
		const { text, encoding } = decodeSubtitleText(Buffer.from(cp1252(FRENCH)));
		expect(text).toBe(FRENCH);
		expect(encoding).toBe('windows-1252');
		expect(text).not.toContain('�');
	});

	it('treats mostly-UTF-8 bytes with one invalid sequence as Windows-1252', () => {
		// A Windows-1252 file whose only accented bytes happen to form one valid
		// UTF-8 pair must not be decoded as UTF-8 with replacement characters.
		const bytes = Buffer.concat([Buffer.from('Ã© ', 'latin1'), cp1252('façonné')]);
		expect(decodeSubtitleText(bytes).text).not.toContain('�');
	});

	it('honours and strips a BOM', () => {
		const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(FRENCH, 'utf-8')]);
		expect(decodeSubtitleText(utf8Bom)).toEqual({ text: FRENCH, encoding: 'utf-8' });

		const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(FRENCH, 'utf16le')]);
		expect(decodeSubtitleText(utf16le)).toEqual({ text: FRENCH, encoding: 'utf-16le' });
	});
});

describe('subtitleBytesToUtf8', () => {
	it('returns UTF-8 bytes unchanged', () => {
		const bytes = Buffer.from(FRENCH, 'utf-8');
		expect(subtitleBytesToUtf8(bytes)).toBe(bytes);
	});

	it('converts Windows-1252 and BOM-prefixed content to plain UTF-8', () => {
		expect(subtitleBytesToUtf8(cp1252(FRENCH)).toString('utf-8')).toBe(FRENCH);
		const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(FRENCH, 'utf16le')]);
		expect(subtitleBytesToUtf8(utf16le).toString('utf-8')).toBe(FRENCH);
	});
});
