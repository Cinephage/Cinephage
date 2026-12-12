/**
 * List CSV import resolution
 *
 * Resolves parsed CSV rows to TMDB titles: IMDb rows through TMDB find (with a
 * title + year search as fallback), Letterboxd rows through title + year search.
 */

import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
import type { IdResolutionResult } from '../ExternalIdResolver.js';
import type { CsvImportParseResult, CsvImportRow } from './csv.js';
import type { CsvImportedItem, CsvImportResult, CsvImportUnmatchedRow } from './types.js';

/** Unmatched rows reported back to the user, at most. */
export const CSV_IMPORT_MAX_UNMATCHED_REPORTED = 100;

/** The part of ExternalIdResolver the import needs (injected for tests). */
export interface CsvImportResolver {
	resolveItemsBatch(
		items: Array<{ imdbId?: string; title: string; year?: number }>,
		mediaType: SmartListMediaType,
		concurrency?: number
	): Promise<IdResolutionResult[]>;
}

export async function resolveCsvImport(
	parsed: CsvImportParseResult,
	mediaType: SmartListMediaType,
	resolver: CsvImportResolver,
	options: { fileName?: string; now?: Date } = {}
): Promise<CsvImportResult> {
	const wanted: CsvImportRow[] = parsed.rows.filter((row) => row.kind === mediaType);
	const skippedCount = parsed.invalidRows + (parsed.rows.length - wanted.length);

	const resolutions = await resolver.resolveItemsBatch(
		wanted.map((row) => ({ imdbId: row.imdbId, title: row.title, year: row.year })),
		mediaType,
		10
	);

	const items: CsvImportedItem[] = [];
	const unmatched: CsvImportUnmatchedRow[] = [];
	const seen = new Set<number>();
	let unmatchedCount = 0;
	let duplicateCount = 0;

	wanted.forEach((row, index) => {
		const resolution = resolutions[index];
		if (!resolution?.success || !resolution.tmdbId) {
			unmatchedCount++;
			if (unmatched.length < CSV_IMPORT_MAX_UNMATCHED_REPORTED) {
				unmatched.push({ title: row.title, year: row.year, imdbId: row.imdbId });
			}
			return;
		}
		if (seen.has(resolution.tmdbId)) {
			duplicateCount++;
			return;
		}
		seen.add(resolution.tmdbId);
		items.push({
			tmdbId: resolution.tmdbId,
			title: resolution.title || row.title,
			year: resolution.year ?? row.year,
			imdbId: row.imdbId,
			posterPath: resolution.posterPath ?? null
		});
	});

	return {
		format: parsed.format,
		fileName: options.fileName,
		importedAt: (options.now ?? new Date()).toISOString(),
		totalRows: parsed.totalRows,
		matchedCount: items.length,
		unmatchedCount,
		skippedCount,
		duplicateCount,
		truncated: parsed.truncated,
		rowLimit: parsed.rowLimit,
		items,
		unmatched
	};
}
