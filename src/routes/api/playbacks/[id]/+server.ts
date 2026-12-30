/** GET /api/playbacks/{id} - one playback snapshot (member or invited while open). */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	getPlaybackContextService,
	playbackErrorResponse
} from '#lib/server/playback/context/index.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	try {
		const snapshot = getPlaybackContextService().getPlayback(
			event.locals.user!.id,
			event.params.id
		);
		return Response.json(snapshot);
	} catch (error) {
		return playbackErrorResponse(error);
	}
};
