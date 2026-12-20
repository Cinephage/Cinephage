/** GET /api/livetv/player/channels — the player's surf list with now/next attached. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	listPlayerChannels,
	PLAYER_CHANNEL_PAGE_DEFAULT,
	PLAYER_CHANNEL_PAGE_MAX
} from '#lib/server/livetv/player/index.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LiveTvPlayerChannels', logDomain: 'livetv' });

/** Channel list for the native Live TV player */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	try {
		const { url } = event;
		const rawStart = Number.parseInt(url.searchParams.get('start') ?? '0', 10);
		const rawLimit = Number.parseInt(
			url.searchParams.get('limit') ?? String(PLAYER_CHANNEL_PAGE_DEFAULT),
			10
		);
		const ids = (url.searchParams.get('ids') ?? '')
			.split(',')
			.map((id) => id.trim())
			.filter(Boolean);

		const result = await listPlayerChannels({
			q: url.searchParams.get('q'),
			category: url.searchParams.get('category'),
			ids: ids.length > 0 ? ids : null,
			start: Number.isFinite(rawStart) ? Math.max(rawStart, 0) : 0,
			limit: Number.isFinite(rawLimit)
				? Math.min(Math.max(rawLimit, 1), PLAYER_CHANNEL_PAGE_MAX)
				: PLAYER_CHANNEL_PAGE_DEFAULT
		});
		return Response.json(result);
	} catch (error) {
		logger.error(
			'[API] Failed to list Live TV player channels',
			error instanceof Error ? error : undefined
		);
		return Response.json({ error: 'Failed to get channels' }, { status: 500 });
	}
};
