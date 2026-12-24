import type { RequestHandler } from './$types';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	NotificationConnectionError,
	NotificationConnectionStore
} from '#lib/server/notifications/core/connections.js';
import { notificationConnectionUpdateSchema } from '#lib/validation/schemas.js';
import { NotFoundError } from '#lib/errors/index.js';

/** PATCH /api/user/notifications/connections/[id] - update one of the caller's own. */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const body = await parseBody(event.request, notificationConnectionUpdateSchema);
	try {
		const connection = await new NotificationConnectionStore(event.locals.user!.id).update(
			event.params.id,
			body
		);
		if (!connection) throw new NotFoundError('Notification connection', event.params.id);
		return Response.json({ connection });
	} catch (error) {
		if (error instanceof NotificationConnectionError) {
			return Response.json({ success: false, error: error.message }, { status: 400 });
		}
		throw error;
	}
};

/** DELETE /api/user/notifications/connections/[id] - remove one of the caller's own. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const store = new NotificationConnectionStore(event.locals.user!.id);
	if (!(await store.delete(event.params.id))) {
		throw new NotFoundError('Notification connection', event.params.id);
	}
	return Response.json({ success: true });
};
