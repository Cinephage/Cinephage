import type { RequestHandler } from './$types';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getWatchlistService } from '#lib/server/watchlists/WatchlistService.js';

/** POST /api/user/watchlists/[id]/sync - read the list now instead of within the hour. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	return Response.json(
		await getWatchlistService().syncOwned(event.locals.user!.id, event.params.id)
	);
};
