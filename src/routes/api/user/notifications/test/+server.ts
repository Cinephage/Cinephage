import type { RequestHandler } from './$types';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	NotificationConnectionError,
	NotificationConnectionStore
} from '#lib/server/notifications/core/connections.js';
import { getNotificationAgent } from '#lib/server/notifications/core/registry.js';
import { renderTestNotification } from '#lib/server/notifications/core/render.js';
import { notificationConnectionTestSchema } from '#lib/validation/schemas.js';
import { NotFoundError } from '#lib/errors/index.js';

/** POST /api/user/notifications/test - try a draft before it is saved. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const body = await parseBody(event.request, notificationConnectionTestSchema);
	const agent = getNotificationAgent(body.provider);
	if (!agent) throw new NotFoundError('Notification provider', body.provider);

	const store = new NotificationConnectionStore(event.locals.user!.id);
	try {
		const config = await store.prepareDraftConfig(
			body.provider,
			body.config ?? {},
			body.connectionId
		);
		return Response.json(
			await agent.test(config, renderTestNotification(), await store.personalNetworkPolicy())
		);
	} catch (error) {
		if (error instanceof NotificationConnectionError) {
			return Response.json({ ok: false, error: error.message }, { status: 400 });
		}
		throw error;
	}
};
