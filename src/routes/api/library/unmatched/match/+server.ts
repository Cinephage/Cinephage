import type { RequestHandler } from './$types.js';
import { unmatchedFileService } from '#lib/server/library/unmatched-file-service.js';
import { parseBody } from '#lib/server/api/validate.js';
import { unmatchedMatchSchema } from '#lib/validation/schemas.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LibraryUnmatchedMatchApi', logDomain: 'scans' });

export const POST: RequestHandler = async ({ request }: { request: Request }) => {
	try {
		const {
			fileIds,
			tmdbId,
			musicId,
			mediaType,
			season,
			episode,
			episodeEnd,
			episodeMapping,
			trackMapping
		} = await parseBody(request, unmatchedMatchSchema);

		const result = await unmatchedFileService.matchFiles({
			fileIds,
			tmdbId,
			musicId,
			mediaType,
			season,
			episode,
			episodeEnd,
			episodeMapping,
			trackMapping
		});

		const firstError = result.errors.length > 0 ? result.errors[0] : undefined;

		// Music has no equivalent LibraryDataChangedEvent source at this time - the
		// manual-import wizard's own execute route skips this emission for
		// music too (#import/execute), relying on the music pages' own
		// refresh path instead.
		if (result.matched > 0 && mediaType !== 'music') {
			libraryMediaEvents.emitLibraryDataChanged({
				source: mediaType === 'tv' ? 'series' : 'movie',
				reason: 'unmatched-matched',
				tmdbId
			});
		}

		return Response.json({
			success: result.matched > 0,
			error: result.matched === 0 ? firstError : undefined,
			data: result,
			meta: {
				timestamp: new Date().toISOString(),
				request: {
					fileCount: fileIds.length,
					tmdbId,
					mediaType
				}
			}
		});
	} catch (error) {
		logger.error(
			{ error: error instanceof Error ? error.message : String(error) },
			'[API] Error matching files'
		);
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to match files',
				data: null
			},
			{ status: 500 }
		);
	}
};
