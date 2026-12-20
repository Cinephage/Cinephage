/** POST /api/livetv/player/stop — end a player playback session and revoke its token. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getPlaySessionService } from '#lib/server/livetv/player/PlaySessionService.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LiveTvPlayerStop', logDomain: 'livetv' });

/** Stop the native Live TV playback session */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const user = event.locals.user!;

	let body: { sessionId?: unknown };
	try {
		body = (await event.request.json()) as { sessionId?: unknown };
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}
	const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
	if (!sessionId) return Response.json({ error: 'sessionId is required' }, { status: 400 });

	try {
		const result = getPlaySessionService().stop(sessionId, user.id);
		if (result === 'forbidden') {
			return Response.json({ error: 'Playback session not found' }, { status: 403 });
		}
		return new Response(null, { status: 204 });
	} catch (error) {
		logger.error(
			'[API] Failed to stop Live TV player playback',
			error instanceof Error ? error : undefined
		);
		return Response.json({ error: 'Failed to stop playback' }, { status: 500 });
	}
};
