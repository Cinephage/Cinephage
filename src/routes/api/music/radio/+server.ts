import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getRadio } from '#lib/server/music/radio.js';

const querySchema = z.object({
	kind: z.enum(['artist', 'album', 'track']),
	id: z.string().min(1),
	limit: z.coerce.number().int().min(1).max(100).default(30),
	/** Comma-separated track ids already queued: continue the station past them. */
	exclude: z.string().max(20000).optional(),
	/** Comma-separated artist ids this station session dropped after skips. */
	excludeArtists: z.string().max(10000).optional()
});

function idList(value: string | undefined, cap: number): string[] {
	if (!value) return [];
	return [
		...new Set(
			value
				.split(',')
				.map((item) => item.trim())
				.filter(Boolean)
		)
	].slice(0, cap);
}

/**
 * GET /api/music/radio?kind=artist|album|track&id=…&limit=30 - a stable daily
 * radio seed. Pass `exclude` (tracks) and `excludeArtists` to get the next
 * batch of the same station instead of its start.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const parsed = querySchema.safeParse(Object.fromEntries(event.url.searchParams));
	if (!parsed.success) return Response.json({ error: 'Invalid query' }, { status: 400 });

	const outcome = await getRadio(parsed.data.kind, parsed.data.id, parsed.data.limit, {
		excludeTrackIds: idList(parsed.data.exclude, 200),
		excludeArtistIds: idList(parsed.data.excludeArtists, 100)
	});
	if (outcome.status === 'invalid-kind') {
		return Response.json({ error: 'Unknown radio kind' }, { status: 400 });
	}
	if (outcome.status === 'missing') {
		return Response.json({ error: 'Radio seed not found' }, { status: 404 });
	}
	return Response.json({ success: true, ...outcome.radio });
};
