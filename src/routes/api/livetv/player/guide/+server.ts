/** GET /api/livetv/player/guide - guide programmes keyed by lineup item id. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	getPlayerGuide,
	PLAYER_GUIDE_DEFAULT_WINDOW_MS,
	PLAYER_GUIDE_MAX_WINDOW_MS
} from '#lib/server/livetv/player/index.js';
import { resolveGuideLanguageTag } from '#lib/server/livetv/epg/guide-language.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LiveTvPlayerGuide', logDomain: 'livetv' });

function parseDate(value: string | null): Date | null | 'invalid' {
	if (!value) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? 'invalid' : date;
}

/** Programme guide for the native Live TV player */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	try {
		const { url } = event;
		const parsedStart = parseDate(url.searchParams.get('start'));
		const parsedEnd = parseDate(url.searchParams.get('end'));
		if (parsedStart === 'invalid' || parsedEnd === 'invalid') {
			return Response.json({ error: 'start and end must be ISO timestamps' }, { status: 400 });
		}

		const start = parsedStart ?? new Date();
		const end = parsedEnd ?? new Date(start.getTime() + PLAYER_GUIDE_DEFAULT_WINDOW_MS);
		if (start >= end) {
			return Response.json({ error: 'start must be before end' }, { status: 400 });
		}
		if (end.getTime() - start.getTime() > PLAYER_GUIDE_MAX_WINDOW_MS) {
			return Response.json({ error: 'Guide window must be 7 days or less' }, { status: 400 });
		}

		const channelIds = (url.searchParams.get('channelIds') ?? '')
			.split(',')
			.map((id) => id.trim())
			.filter(Boolean);
		const lang = await resolveGuideLanguageTag(url);

		return Response.json(
			await getPlayerGuide({
				start,
				end,
				channelIds: channelIds.length > 0 ? channelIds : null,
				lang
			})
		);
	} catch (error) {
		logger.error(
			'[API] Failed to get Live TV player guide',
			error instanceof Error ? error : undefined
		);
		return Response.json({ error: 'Failed to get guide' }, { status: 500 });
	}
};
