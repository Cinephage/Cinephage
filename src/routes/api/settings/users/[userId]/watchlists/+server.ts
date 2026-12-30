/**
 * GET /api/settings/users/[userId]/watchlists - the watchlists a user linked,
 * without their tokens or anything that is on them.
 *
 * Auth: admin only. Unknown users 404.
 */

import type { RequestHandler } from './$types.js';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getWatchlistService } from '#lib/server/watchlists/WatchlistService.js';

/** The watchlists a user has linked. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { userId } = event.params;
	if (!db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get()) {
		return Response.json({ success: false, error: 'Unknown user' }, { status: 404 });
	}

	const { accounts } = await getWatchlistService().overview(userId);
	return Response.json({ success: true, accounts });
};
