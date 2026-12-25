import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getQueueSeed } from '#lib/server/music/queue.js';

/**
 * GET /api/music/queue?kind=album|artist|playlist|track|mix&id=…
 *
 * The server's natural order for a source, as track cards. The player owns
 * the queue itself and applies its own edits on top.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const kind = event.url.searchParams.get('kind') ?? '';
	const id = event.url.searchParams.get('id') ?? '';
	if (!kind || !id) return Response.json({ error: 'kind and id are required' }, { status: 400 });

	const outcome = getQueueSeed(kind, id, event.locals.user!.id);
	if (outcome.status === 'invalid-kind') {
		return Response.json({ error: 'Unknown queue kind' }, { status: 400 });
	}
	if (outcome.status === 'missing') {
		return Response.json({ error: 'Queue source not found' }, { status: 404 });
	}
	return Response.json({ success: true, ...outcome.queue });
};
