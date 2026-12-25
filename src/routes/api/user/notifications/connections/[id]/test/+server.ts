import type { RequestHandler } from './$types';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getNotificationDeliveryService } from '#lib/server/notifications/core/delivery.js';
import { NotFoundError } from '#lib/errors/index.js';

/**
 * POST /api/user/notifications/connections/[id]/test
 * Sends the canned test message to one of the caller's own connections. A failed
 * delivery is a 200 with `{ ok: false, error }`, like the admin endpoint.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const result = await getNotificationDeliveryService().test(
		event.params.id,
		event.locals.user!.id
	);
	if (result.error === 'Connection not found') {
		throw new NotFoundError('Notification connection', event.params.id);
	}
	return Response.json(result);
};
