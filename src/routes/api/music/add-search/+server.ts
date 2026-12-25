import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { createChildLogger } from '#lib/logging/index.js';
import { searchDeezerToAdd, searchMusicBrainzToAdd } from '#lib/server/music/add-search.js';

const logger = createChildLogger({ module: 'MusicAddSearchApi', logDomain: 'system' });

const querySchema = z.object({
	provider: z.enum(['deezer', 'musicbrainz']),
	kind: z.enum(['artist', 'album', 'song']),
	q: z.string().trim().min(1).max(200),
	artist: z.string().trim().max(200).optional()
});

/** GET /api/music/add-search?provider=&kind=&q=&artist= - the "Add music" modal. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const parsed = querySchema.safeParse(Object.fromEntries(event.url.searchParams));
	if (!parsed.success) {
		return Response.json({ error: 'Invalid query' }, { status: 400 });
	}

	const { provider, kind, q, artist } = parsed.data;
	try {
		const search = provider === 'deezer' ? searchDeezerToAdd : searchMusicBrainzToAdd;
		return Response.json({ success: true, results: await search({ kind, query: q, artist }) });
	} catch (err) {
		const details = err instanceof Error ? err.message : String(err);
		logger.warn({ err: details, provider, kind }, '[MusicAddSearch] search failed');
		return Response.json({ error: 'Search failed', details }, { status: 502 });
	}
};
