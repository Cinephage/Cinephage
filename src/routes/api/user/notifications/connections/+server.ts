import type { RequestHandler } from './$types';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	NotificationConnectionError,
	NotificationConnectionStore
} from '#lib/server/notifications/core/connections.js';
import { listNotificationAgents } from '#lib/server/notifications/core/registry.js';
import { PERSONAL_ADMIN_EVENTS, PERSONAL_EVENTS } from '#lib/server/notifications/core/events.js';
import { notificationConnectionCreateSchema } from '#lib/validation/schemas.js';

/**
 * GET /api/user/notifications/connections
 * The caller's own connections, with the providers and events they can pick.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const user = event.locals.user!;

	return Response.json({
		connections: await new NotificationConnectionStore(user.id).list(),
		providers: listNotificationAgents()
			.filter((agent) => agent.personal)
			.map(({ id, label, fields }) => ({ id, label, fields })),
		events: [...(user.role === 'admin' ? PERSONAL_ADMIN_EVENTS : []), ...PERSONAL_EVENTS]
	});
};

/** POST /api/user/notifications/connections - add one of the caller's own. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const body = await parseBody(event.request, notificationConnectionCreateSchema);
	try {
		const connection = await new NotificationConnectionStore(event.locals.user!.id).create({
			name: body.name,
			provider: body.provider,
			enabled: body.enabled,
			events: body.events ?? [],
			config: body.config ?? {}
		});
		return Response.json({ connection }, { status: 201 });
	} catch (error) {
		if (error instanceof NotificationConnectionError) {
			return Response.json({ success: false, error: error.message }, { status: 400 });
		}
		throw error;
	}
};
