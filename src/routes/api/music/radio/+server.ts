import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getRadio } from '#lib/server/music/radio.js';

const querySchema = z.object({
	kind: z.enum(['artist', 'album', 'track']),
	id: z.string().min(1),
	limit: z.coerce.number().int().min(1).max(100).default(30)
});

/** GET /api/music/radio?kind=artist|album|track&id=…&limit=30 - a stable daily radio seed. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const parsed = querySchema.safeParse(Object.fromEntries(event.url.searchParams));
	if (!parsed.success) return Response.json({ error: 'Invalid query' }, { status: 400 });

	const outcome = await getRadio(parsed.data.kind, parsed.data.id, parsed.data.limit);
	if (outcome.status === 'invalid-kind') {
		return Response.json({ error: 'Unknown radio kind' }, { status: 400 });
	}
	if (outcome.status === 'missing') {
		return Response.json({ error: 'Radio seed not found' }, { status: 404 });
	}
	return Response.json({ success: true, ...outcome.radio });
};
