import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CsvImportError, parseCsv, parseListImportCsv } from './csv.js';

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8');

describe('parseCsv', () => {
	it('handles quoted fields, doubled quotes, embedded newlines, CRLF and a BOM', () => {
		const text = '﻿a,b,c\r\n"x, y","say ""hi""","two\nlines"\r\n1,,3';
		expect(parseCsv(text)).toEqual([
			['a', 'b', 'c'],
			['x, y', 'say "hi"', 'two\nlines'],
			['1', '', '3']
		]);
	});

	it('does not add an empty record for a trailing newline', () => {
		expect(parseCsv('a,b\n1,2\n')).toEqual([
			['a', 'b'],
			['1', '2']
		]);
	});
});

describe('parseListImportCsv', () => {
	it('reads a Letterboxd watchlist export', () => {
		const result = parseListImportCsv(fixture('letterboxd-watchlist.csv'));
		expect(result.format).toBe('letterboxd');
		expect(result.totalRows).toBe(3);
		expect(result.truncated).toBe(false);
		expect(result.rows).toEqual([
			{ title: 'The Matrix', year: 1999, kind: 'movie' },
			{ title: 'Crouching Tiger, Hidden Dragon', year: 2000, kind: 'movie' },
			{ title: 'Parasite', year: 2019, kind: 'movie' }
		]);
	});

	it('skips the preamble of a Letterboxd list export', () => {
		const result = parseListImportCsv(fixture('letterboxd-list.csv'));
		expect(result.format).toBe('letterboxd');
		expect(result.rows).toEqual([
			{ title: 'Heat', year: 1995, kind: 'movie' },
			{ title: 'Spirited Away', year: 2001, kind: 'movie' }
		]);
	});

	it('reads an IMDb export and maps title types', () => {
		const result = parseListImportCsv(fixture('imdb-list.csv'));
		expect(result.format).toBe('imdb');
		expect(result.totalRows).toBe(6);
		// The TV episode and the video game are neither a movie nor a series.
		expect(result.invalidRows).toBe(2);
		expect(result.rows).toEqual([
			{ title: 'The Matrix', year: 1999, imdbId: 'tt0133093', kind: 'movie' },
			{ title: 'Breaking Bad', year: 2008, imdbId: 'tt0903747', kind: 'tv' },
			{ title: 'Chernobyl', year: 2019, imdbId: 'tt7366338', kind: 'tv' },
			{ title: 'Pulp Fiction', year: 1994, imdbId: 'tt0110912', kind: 'movie' }
		]);
	});

	it('accepts an IMDb watchlist with camelCase title types and no year', () => {
		const text =
			'Const,Title,Title Type,Year\ntt0000001,Some Show,tvMiniSeries,\nbad,Odd Row,,1999';
		expect(parseListImportCsv(text).rows).toEqual([
			{ title: 'Some Show', year: undefined, imdbId: 'tt0000001', kind: 'tv' },
			{ title: 'Odd Row', year: 1999, imdbId: undefined, kind: 'movie' }
		]);
	});

	it('caps the rows it reads', () => {
		const lines = ['Name,Year', ...Array.from({ length: 5 }, (_, i) => `Film ${i},2000`)];
		const result = parseListImportCsv(lines.join('\n'), { maxRows: 3 });
		expect(result.rows).toHaveLength(3);
		expect(result.totalRows).toBe(5);
		expect(result.truncated).toBe(true);
		expect(result.rowLimit).toBe(3);
	});

	it('counts rows without a title as invalid', () => {
		const result = parseListImportCsv('Name,Year\n,2001\nReal Film,2002');
		expect(result.invalidRows).toBe(1);
		expect(result.rows).toEqual([{ title: 'Real Film', year: 2002, kind: 'movie' }]);
	});

	it('rejects empty and unrecognized files', () => {
		expect(() => parseListImportCsv('\n\n')).toThrow(CsvImportError);
		expect(() => parseListImportCsv('foo,bar\n1,2')).toThrow(/Unrecognized CSV/);
	});
});
