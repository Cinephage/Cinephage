/**
 * GET /api/playback/continue-watching - the signed-in user's unfinished
 * watches (most recent first), enriched with library artwork/labels so any
 * device can show the same Continue Watching shelf.
 */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { listContinueWatching } from '#lib/server/playback/continue-watching.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** Continue-watching entries for the signed-in user */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const user = event.locals.user!;
	const rawLimit = event.url.searchParams.get('limit');
	const parsed = rawLimit !== null ? Number.parseInt(rawLimit, 10) : DEFAULT_LIMIT;
	const limit = Number.isFinite(parsed) ? Math.min(MAX_LIMIT, Math.max(1, parsed)) : DEFAULT_LIMIT;
	try {
		const items = await listContinueWatching(user.id, limit, hiddenLibrariesFor(user));
		return Response.json({ items });
	} catch {
		return Response.json(
			{ error: 'Failed to load continue watching', code: 'CONTINUE_WATCHING_FAILED' },
			{ status: 500 }
		);
	}
};
