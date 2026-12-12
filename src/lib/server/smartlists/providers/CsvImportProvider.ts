/**
 * CSV Import Provider
 *
 * Serves the titles a user imported from a Letterboxd or IMDb CSV export.
 * The import resolves each row to a TMDB id once, at upload time, and the
 * smart list stores the result in externalSourceConfig.csvImport; refreshes
 * read it back from there instead of fetching anything.
 */

import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
import type { CsvImportSnapshot } from '../import/types.js';
import type { ExternalListProvider, ExternalListResult } from './types.js';

export const CSV_IMPORT_PROVIDER = 'csv-import';

function snapshotOf(config: unknown): CsvImportSnapshot | null {
	if (!config || typeof config !== 'object') return null;
	const snapshot = (config as { csvImport?: unknown }).csvImport;
	if (!snapshot || typeof snapshot !== 'object') return null;
	const items = (snapshot as { items?: unknown }).items;
	return Array.isArray(items) ? (snapshot as CsvImportSnapshot) : null;
}

export class CsvImportProvider implements ExternalListProvider {
	readonly type = CSV_IMPORT_PROVIDER;
	readonly name = 'CSV Import';

	validateConfig(config: unknown): boolean {
		const snapshot = snapshotOf(config);
		return (
			snapshot !== null &&
			snapshot.items.length > 0 &&
			snapshot.items.every(
				(item) =>
					Number.isInteger(item?.tmdbId) && item.tmdbId > 0 && typeof item.title === 'string'
			)
		);
	}

	async fetchItems(
		config: unknown,
		_mediaType: SmartListMediaType | ''
	): Promise<ExternalListResult> {
		const snapshot = snapshotOf(config);
		if (!snapshot) {
			return { items: [], totalCount: 0, failedCount: 0, error: 'No imported CSV data' };
		}

		return {
			items: snapshot.items.map((item) => ({
				tmdbId: item.tmdbId,
				imdbId: item.imdbId,
				title: item.title,
				year: item.year,
				posterPath: item.posterPath ?? null
			})),
			totalCount: snapshot.items.length,
			failedCount: 0
		};
	}
}
