/**
 * GET /api/playback/sessions - active playback sessions for the admin
 * "now playing" list (admin only; viewers cannot enumerate other users).
 */

import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getPlaybackManager } from '#lib/server/playback/manager.js';
import { summarizeSessions } from '#lib/server/playback/session-listing.js';

/** List the signed-in user's active playback sessions */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	try {
		const sessions = getPlaybackManager()
			.listSessions()
			.filter(
				(session) =>
					session.status === 'starting' ||
					session.status === 'running' ||
					(session.method === 'direct' && session.status === 'idle')
			);
		return Response.json({ sessions: await summarizeSessions(sessions) });
	} catch {
		return Response.json(
			{ error: 'Failed to load playback sessions', code: 'SESSIONS_FAILED' },
			{ status: 500 }
		);
	}
};
