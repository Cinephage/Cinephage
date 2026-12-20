/** GET /api/livetv/player/info - Live TV availability and capability probe. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getPlayerInfo } from '#lib/server/livetv/player/index.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LiveTvPlayerInfo', logDomain: 'livetv' });

/** Native player info for a channel: title, stream URL and programme */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	try {
		return Response.json(await getPlayerInfo());
	} catch (error) {
		logger.error(
			'[API] Failed to get Live TV player info',
			error instanceof Error ? error : undefined
		);
		return Response.json({ error: 'Failed to get Live TV info' }, { status: 500 });
	}
};
