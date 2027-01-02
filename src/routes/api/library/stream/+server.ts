import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { isAppError } from '#lib/errors/index.js';
import { streamAddSchema } from '#lib/validation/schemas.js';
import { addStreamOnlyTitle } from '#lib/server/library/stream-only.js';
import { isStreamPlaceholderAvailable } from '#lib/server/streaming/stream-placeholders.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'StreamOnlyApi', logDomain: 'scans' });

/**
 * POST /api/library/stream
 * Add (or reuse) a movie/series as a stream-only library entry: streamer
 * profile plus permanent .strm files, so the title plays immediately with no
 * request and no download. "Watch" calls this then opens Play; "Stream" calls
 * it and leaves the new Play button on the detail page.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const data = await parseBody(event.request, streamAddSchema);
		if (!(await isStreamPlaceholderAvailable())) {
			return Response.json(
				{ success: false, error: 'Streaming is not configured on this Cinephage instance' },
				{ status: 409 }
			);
		}
		const result = await addStreamOnlyTitle(
			data.mediaType,
			data.tmdbId,
			data.mediaType === 'series' && (data.seasons || data.episodes)
				? { seasons: data.seasons, episodes: data.episodes }
				: undefined
		);
		return Response.json({ success: true, ...result });
	} catch (error) {
		logger.error('[API] Stream-only add failed', error instanceof Error ? error : undefined);
		if (isAppError(error)) {
			return Response.json({ success: false, ...error.toJSON() }, { status: error.statusCode });
		}
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to add stream'
			},
			{ status: 500 }
		);
	}
};
