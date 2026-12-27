import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { listRecentTracks } from '#lib/server/music/listening.js';

const querySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(20)
});

/** GET /api/music/recents - the signed-in user's recently played tracks. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const parsed = querySchema.safeParse(Object.fromEntries(event.url.searchParams));
	if (!parsed.success) return Response.json({ error: 'Invalid query' }, { status: 400 });

	const tracks = listRecentTracks(event.locals.user!.id, parsed.data.limit);
	return Response.json({ success: true, tracks });
};
