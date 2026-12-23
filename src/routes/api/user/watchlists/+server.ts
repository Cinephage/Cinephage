import type { RequestHandler } from './$types';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getWatchlistService } from '#lib/server/watchlists/WatchlistService.js';

/** GET /api/user/watchlists - the caller's linked watchlists, and what can be linked. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	return Response.json(await getWatchlistService().overview(event.locals.user!.id));
};
