/**
 * Smart List CSV Import API
 * POST /api/smartlists/import/csv - Parse a Letterboxd or IMDb CSV export and
 * resolve its rows to TMDB titles (multipart/form-data: "file", "mediaType").
 *
 * Nothing is saved here: the editor keeps the returned items and sends them
 * with the smart list when the user saves it.
 */

import type { RequestHandler } from './$types';
import { createChildLogger } from '#lib/logging/index.js';
import { externalIdResolver } from '#lib/server/smartlists/ExternalIdResolver.js';
import {
	CSV_IMPORT_MAX_BYTES,
	CsvImportError,
	parseListImportCsv,
	type CsvImportParseResult
} from '#lib/server/smartlists/import/csv.js';
import { resolveCsvImport } from '#lib/server/smartlists/import/resolve.js';

const logger = createChildLogger({ module: 'SmartListsCsvImportApi', logDomain: 'monitoring' });

/** Read titles from an uploaded CSV file. */
export const POST: RequestHandler = async ({ request }) => {
	let formData: FormData;
	try {
		formData = await request.formData();
	} catch {
		return Response.json({ success: false, error: 'Invalid upload' }, { status: 400 });
	}

	const file = formData.get('file');
	if (!(file instanceof File)) {
		return Response.json({ success: false, error: 'No file provided' }, { status: 400 });
	}
	if (file.size > CSV_IMPORT_MAX_BYTES) {
		return Response.json(
			{
				success: false,
				error: `CSV file is too large (max ${CSV_IMPORT_MAX_BYTES / (1024 * 1024)} MB)`
			},
			{ status: 413 }
		);
	}

	const mediaType = formData.get('mediaType');
	if (mediaType !== 'movie' && mediaType !== 'tv') {
		return Response.json(
			{ success: false, error: "mediaType must be 'movie' or 'tv'" },
			{ status: 400 }
		);
	}

	let parsed: CsvImportParseResult;
	try {
		parsed = parseListImportCsv(await file.text());
	} catch (error) {
		if (error instanceof CsvImportError) {
			return Response.json({ success: false, error: error.message }, { status: 400 });
		}
		throw error;
	}

	const result = await resolveCsvImport(parsed, mediaType, externalIdResolver, {
		fileName: file.name ? file.name.slice(0, 255) : undefined
	});

	logger.info(
		{
			format: result.format,
			mediaType,
			totalRows: result.totalRows,
			matched: result.matchedCount,
			unmatched: result.unmatchedCount,
			skipped: result.skippedCount,
			duplicates: result.duplicateCount,
			truncated: result.truncated
		},
		'[CsvImport] Resolved CSV import'
	);

	return Response.json({ success: true, ...result });
};
