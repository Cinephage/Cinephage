/**
 * List CSV import types, shared by the server and the smart list editor.
 */

/** Which export a CSV file came from. */
export type CsvImportFormat = 'letterboxd' | 'imdb';

/** A row resolved to a TMDB title, as stored on the smart list. */
export interface CsvImportedItem {
	tmdbId: number;
	title: string;
	year?: number;
	imdbId?: string;
	posterPath?: string | null;
}

/** What a smart list keeps of a CSV import (externalSourceConfig.csvImport). */
export interface CsvImportSnapshot {
	format: CsvImportFormat;
	fileName?: string;
	importedAt: string;
	totalRows: number;
	matchedCount: number;
	unmatchedCount: number;
	skippedCount: number;
	items: CsvImportedItem[];
}

export interface CsvImportUnmatchedRow {
	title: string;
	year?: number;
	imdbId?: string;
}

/** skippedCount counts rows for the other media type (a series in a movie list) or with no usable title. */
export interface CsvImportResult extends CsvImportSnapshot {
	/** Rows that resolved to a title already imported from an earlier row. */
	duplicateCount: number;
	/** True when the file had more rows than the import reads. */
	truncated: boolean;
	/** Most data rows the import reads from one file. */
	rowLimit: number;
	unmatched: CsvImportUnmatchedRow[];
}
