/**
 * POST /api/playback/session/[sessionId]/stop - kill a playback session.
 * Kills the ffmpeg job (if any) and removes the session directory. Idempotent:
 * stopping an already-gone session still answers 200.
 */

import type { RequestHandler } from './$types.js';
import { isAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import { getPlaybackManager } from '#lib/server/playback/manager.js';

/** Stop a playback session */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const user = event.locals.user!;

	// Admins can end any session (the settings page now-playing list); everyone
	// else can only end their own.
	const result = await getPlaybackManager().stop(
		event.params.sessionId,
		isAdmin(event) ? undefined : user.id
	);
	if (result === 'forbidden') {
		return Response.json({ error: 'Forbidden', code: 'FORBIDDEN' }, { status: 403 });
	}
	return Response.json({ ok: true, stopped: result === 'stopped' });
};
