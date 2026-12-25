import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { deezerDiscography } from '#lib/server/music/add-search.js';

const querySchema = z.object({
	deezerArtistId: z.coerce.number().int().positive(),
	releases: z.enum(['albums', 'albumsEps', 'all']).default('albums')
});

/** GET the Deezer album ids an artist add would store; the bulk route adds them. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const parsed = querySchema.safeParse(Object.fromEntries(event.url.searchParams));
	if (!parsed.success) {
		return Response.json({ error: 'Invalid query' }, { status: 400 });
	}

	const { deezerArtistId, releases } = parsed.data;
	return Response.json({
		success: true,
		albumIds: await deezerDiscography(deezerArtistId, releases)
	});
};
