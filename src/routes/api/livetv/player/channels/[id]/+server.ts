/** GET /api/livetv/player/channels/[id] - one lineup channel with now/next. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getPlayerChannel } from '#lib/server/livetv/player/index.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LiveTvPlayerChannel', logDomain: 'livetv' });

/** One channel and its current programme for the native player */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	try {
		const channel = await getPlayerChannel(event.params.id);
		if (!channel) return Response.json({ error: 'Channel not found' }, { status: 404 });
		return Response.json(channel);
	} catch (error) {
		logger.error(
			'[API] Failed to get Live TV player channel',
			error instanceof Error ? error : undefined
		);
		return Response.json({ error: 'Failed to get channel' }, { status: 500 });
	}
};
