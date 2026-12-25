import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getWatchlistService } from '#lib/server/watchlists/WatchlistService.js';

const updateSchema = z.object({
	enabled: z.boolean().optional(),
	requestMovies: z.boolean().optional(),
	requestSeries: z.boolean().optional(),
	/** Also request what was on the list before it was linked. */
	requestExisting: z.literal(true).optional()
});

/** PATCH /api/user/watchlists/[id] */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const changes = await parseBody(event.request, updateSchema);
	await getWatchlistService().update(event.locals.user!.id, event.params.id, changes);
	return Response.json({ success: true });
};

/** DELETE /api/user/watchlists/[id] - unlink; the requests it made stay. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	await getWatchlistService().unlink(event.locals.user!.id, event.params.id);
	return Response.json({ success: true });
};
