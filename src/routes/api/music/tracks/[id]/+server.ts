import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { isAppError } from '#lib/errors/index.js';
import { musicTrackService } from '#lib/server/music/MusicTrackService.js';

const patchTrackSchema = z.object({
	monitored: z.boolean()
});

/**
 * PATCH /api/music/tracks/[id] - one track's own monitored flag.
 *
 * Acquisition still happens at the album, exactly like an episode's monitor
 * toggle doesn't make the episode its own download unit - this only decides
 * whether that one song is wanted when the album is searched.
 */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let input: z.infer<typeof patchTrackSchema>;
	try {
		input = await parseBody(event.request, patchTrackSchema);
	} catch (err) {
		return Response.json(
			{ error: 'Invalid request', details: err instanceof Error ? err.message : String(err) },
			{ status: 400 }
		);
	}

	try {
		musicTrackService.setMonitored(event.params.id, input.monitored);
		return Response.json({ success: true });
	} catch (error) {
		if (isAppError(error)) {
			return Response.json(
				{ error: error.message, errorCode: error.code },
				{ status: error.statusCode }
			);
		}
		throw error;
	}
};
