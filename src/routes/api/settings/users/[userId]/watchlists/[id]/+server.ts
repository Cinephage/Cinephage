/**
 * PATCH /api/settings/users/[userId]/watchlists/[id] - switch a user's linked
 * watchlist on or off, and choose what it requests. The user is told.
 *
 * Linking takes the user's own sign-in at the service, and asking for what was
 * on a list before it was linked stays their choice: neither is possible here.
 *
 * Auth: admin only. Unknown users and links of somebody else 404.
 */

import type { RequestHandler } from './$types.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { parseBody } from '#lib/server/api/validate.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { isAppError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { getRequestNotificationService } from '#lib/server/requests/RequestNotificationService.js';
import { getWatchlistService } from '#lib/server/watchlists/WatchlistService.js';
import type { WatchlistProviderId } from '#lib/shared/watchlists.js';

const logger = createChildLogger({ module: 'AdminWatchlists', logDomain: 'system' });

const PROVIDER_NAMES: Record<WatchlistProviderId, string> = { trakt: 'Trakt', plex: 'Plex' };

const updateSchema = z
	.strictObject({
		enabled: z.boolean().optional(),
		requestMovies: z.boolean().optional(),
		requestSeries: z.boolean().optional()
	})
	.refine((changes) => Object.keys(changes).length > 0, { message: 'Nothing to change' });

/** Change a watchlist of a user. */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { userId, id } = event.params;
	if (!db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get()) {
		return Response.json({ success: false, error: 'Unknown user' }, { status: 404 });
	}

	try {
		const changes = await parseBody(event.request, updateSchema);
		const service = getWatchlistService();
		const before = (await service.overview(userId)).accounts.find((account) => account.id === id);
		// Refuses a link that is not this user's.
		await service.update(userId, id, changes);

		const changed = Object.fromEntries(
			Object.entries(changes).filter(
				([key, value]) => before?.[key as keyof typeof changes] !== value
			)
		);
		if (before && Object.keys(changed).length > 0) {
			const adminId = event.locals.user!.id;
			logger.info(
				{ adminId, userId, accountId: id, changes: changed },
				'[Watchlist] An administrator changed a watchlist link'
			);
			if (adminId !== userId) await tellOwner(userId, before.provider);
		}
		return Response.json({ success: true });
	} catch (error) {
		if (isAppError(error)) {
			return Response.json(
				{ success: false, error: error.message, code: error.code },
				{ status: error.statusCode }
			);
		}
		throw error;
	}
};

/** The change is made by now, so a feed that cannot be written does not fail it. */
async function tellOwner(userId: string, provider: WatchlistProviderId): Promise<void> {
	try {
		await getRequestNotificationService().addToFeed([userId], 'watchlist_changed', {
			title: PROVIDER_NAMES[provider]
		});
	} catch (error) {
		logger.warn({ err: error, userId }, '[Watchlist] Could not tell the owner of a change');
	}
}
