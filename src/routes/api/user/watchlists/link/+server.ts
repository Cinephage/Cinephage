import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { isAppError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { getWatchlistService } from '#lib/server/watchlists/WatchlistService.js';
import { WATCHLIST_PROVIDERS } from '#lib/shared/watchlists.js';

const logger = createChildLogger({ module: 'UserWatchlistLinkApi', logDomain: 'auth' });

const startSchema = z.object({ provider: z.enum(WATCHLIST_PROVIDERS) });
const pollSchema = startSchema.extend({ handle: z.string().min(1).max(128) });

/** The other service's own words stay in the log: they can hold request details. */
function failed(error: unknown): Response {
	if (isAppError(error)) throw error;
	logger.warn({ err: error }, '[UserWatchlistLink] Linking failed');
	return Response.json(
		{ success: false, error: 'The service did not answer as expected' },
		{ status: 502 }
	);
}

/**
 * POST /api/user/watchlists/link { provider }
 * Starts linking: the caller approves it at `authUrl` while the page polls with PUT.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const { provider } = await parseBody(event.request, startSchema);
	try {
		return Response.json(await getWatchlistService().startLink(provider, event.locals.user!.id));
	} catch (error) {
		return failed(error);
	}
};

/** PUT /api/user/watchlists/link { provider, handle } -> { outcome: pending | expired | linked } */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const { provider, handle } = await parseBody(event.request, pollSchema);
	try {
		const outcome = await getWatchlistService().finishLink(provider, event.locals.user!.id, handle);
		return Response.json({ outcome });
	} catch (error) {
		return failed(error);
	}
};
