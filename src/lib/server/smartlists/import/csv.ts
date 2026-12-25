/**
 * List CSV import parsing
 *
 * Turns a Letterboxd export (watchlist or list: Name, Year, Letterboxd URI)
 * or an IMDb export (list or watchlist: Const, Title, Year, Title Type) into
 * plain rows that can be resolved to TMDB ids. Pure: no I/O, no TMDB calls.
 */

import type { CsvImportFormat } from './types.js';

/** Largest CSV file accepted, in bytes. */
export const CSV_IMPORT_MAX_BYTES = 2 * 1024 * 1024;

/** Most data rows read from one file; matches the largest smart list item limit. */
export const CSV_IMPORT_MAX_ROWS = 1000;

/** The kind of title a row names. */
export type CsvImportRowKind = 'movie' | 'tv';

export interface CsvImportRow {
	title: string;
	year?: number;
	imdbId?: string;
	kind: CsvImportRowKind;
}

export interface CsvImportParseResult {
	format: CsvImportFormat;
	rows: CsvImportRow[];
	/** Data rows read from the file (before the row cap). */
	totalRows: number;
	/** Rows dropped as unusable: no title, or a title type that is neither a movie nor a series. */
	invalidRows: number;
	/** True when the file had more than `rowLimit` rows and the rest were ignored. */
	truncated: boolean;
	/** Most data rows this parse read. */
	rowLimit: number;
}

export class CsvImportError extends Error {
	constructor(
		message: string,
		readonly code: 'empty' | 'too_large' | 'unknown_format'
	) {
		super(message);
		this.name = 'CsvImportError';
	}
}

/**
 * Split CSV text into records (RFC 4180: quoted fields, doubled quotes,
 * embedded commas and newlines, CRLF or LF line ends, optional BOM).
 */
export function parseCsv(text: string): string[][] {
	const records: string[][] = [];
	let record: string[] = [];
	let field = '';
	let inQuotes = false;
	let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

	const endField = () => {
		record.push(field);
		field = '';
	};
	const endRecord = () => {
		endField();
		records.push(record);
		record = [];
	};

	for (; i < text.length; i++) {
		const ch = text[i];
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}

		if (ch === '"') {
			inQuotes = true;
		} else if (ch === ',') {
			endField();
		} else if (ch === '\r') {
			if (text[i + 1] === '\n') i++;
			endRecord();
		} else if (ch === '\n') {
			endRecord();
		} else {
			field += ch;
		}
	}

	if (field !== '' || record.length > 0) {
		endRecord();
	}

	return records;
}

function isBlankRecord(record: string[]): boolean {
	return record.every((cell) => cell.trim() === '');
}

/** IMDb title types, compared with spaces and case removed ("TV Series", "tvSeries"). */
const IMDB_MOVIE_TYPES = new Set(['movie', 'tvmovie', 'short', 'tvshort', 'video', 'tvspecial']);
const IMDB_TV_TYPES = new Set(['tvseries', 'tvminiseries']);

function imdbKind(titleType: string | undefined): CsvImportRowKind | null {
	if (!titleType) return 'movie';
	const key = titleType.replace(/[\s_-]/g, '').toLowerCase();
	if (IMDB_MOVIE_TYPES.has(key)) return 'movie';
	if (IMDB_TV_TYPES.has(key)) return 'tv';
	return null;
}

function parseYear(value: string | undefined): number | undefined {
	const match = value?.match(/^(\d{4})/);
	if (!match) return undefined;
	const year = Number(match[1]);
	return year >= 1870 && year <= 2200 ? year : undefined;
}

interface HeaderMatch {
	format: CsvImportFormat;
	index: number;
	columns: Map<string, number>;
}

/**
 * Find the header row. IMDb files start with it; a Letterboxd list export has
 * a preamble (export version, then the list's own Date/Name/Tags/URL row)
 * before the Position/Name/Year/URL header of the films themselves.
 */
function findHeader(records: string[][]): HeaderMatch | null {
	for (let index = 0; index < records.length; index++) {
		const columns = new Map<string, number>();
		records[index].forEach((cell, col) => {
			const key = cell.trim().toLowerCase();
			if (key && !columns.has(key)) columns.set(key, col);
		});

		if (columns.has('const') && columns.has('title')) {
			return { format: 'imdb', index, columns };
		}
		if (columns.has('name') && columns.has('year')) {
			return { format: 'letterboxd', index, columns };
		}
	}
	return null;
}

/**
 * Parse a Letterboxd or IMDb CSV export into importable rows.
 * Throws CsvImportError when the text is empty or matches neither format.
 */
export function parseListImportCsv(
	text: string,
	options: { maxRows?: number } = {}
): CsvImportParseResult {
	const maxRows = options.maxRows ?? CSV_IMPORT_MAX_ROWS;
	const records = parseCsv(text).filter((record) => !isBlankRecord(record));
	if (records.length === 0) {
		throw new CsvImportError('The CSV file is empty', 'empty');
	}

	const header = findHeader(records);
	if (!header) {
		throw new CsvImportError(
			'Unrecognized CSV: expected a Letterboxd export (Name, Year) or an IMDb export (Const, Title)',
			'unknown_format'
		);
	}

	const cell = (record: string[], name: string): string | undefined => {
		const col = header.columns.get(name);
		const value = col === undefined ? undefined : record[col]?.trim();
		return value ? value : undefined;
	};

	const dataRecords = records.slice(header.index + 1);
	const rows: CsvImportRow[] = [];
	let invalidRows = 0;

	for (const record of dataRecords.slice(0, maxRows)) {
		if (header.format === 'imdb') {
			const title = cell(record, 'title');
			const kind = imdbKind(cell(record, 'title type'));
			if (!title || !kind) {
				invalidRows++;
				continue;
			}
			const constId = cell(record, 'const');
			const imdbId = constId && /^tt\d+$/i.test(constId) ? constId.toLowerCase() : undefined;
			rows.push({ title, year: parseYear(cell(record, 'year')), imdbId, kind });
		} else {
			const title = cell(record, 'name');
			if (!title) {
				invalidRows++;
				continue;
			}
			// Letterboxd only catalogues films.
			rows.push({ title, year: parseYear(cell(record, 'year')), kind: 'movie' });
		}
	}

	return {
		format: header.format,
		rows,
		totalRows: dataRecords.length,
		invalidRows,
		truncated: dataRecords.length > maxRows,
		rowLimit: maxRows
	};
}
