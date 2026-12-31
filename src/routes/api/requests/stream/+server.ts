/**
 * Live request updates over SSE.
 *
 * GET /api/requests/stream - 'requests:refresh' events, filtered per user:
 * admins receive everything, viewers only events about their own requests
 * or their own notifications. With the setting viewersSeeAllRequests on, a
 * viewer who asks for scope=all also hears of changes to other requests.
 */

import type { RequestHandler } from './$types';
import { createSSEStream } from '#lib/server/sse.js';
import {
	requestStreamEvents,
	type RequestRefreshPayload
} from '#lib/server/requests/RequestStreamEvents.js';
import { getRequestSettingsService } from '#lib/server/requests/RequestSettingsService.js';
import { requesterFromLocals } from '#lib/server/requests/http.js';

/** Request changes as they happen (server-sent events). */
export const GET: RequestHandler = async (event) => {
	const requester = requesterFromLocals(event.locals);
	if (!requester) {
		return new Response('Unauthorized', { status: 401 });
	}

	const userId = requester.id;
	const isAdmin = requester.role === 'admin';

	const wantsAll = event.url.searchParams.get('scope') === 'all';

	return createSSEStream((send) => {
		const forward = (payload: RequestRefreshPayload) =>
			void send('requests:refresh', {
				requestId: payload.requestId,
				timestamp: payload.timestamp
			});

		const onRefresh = (payload: RequestRefreshPayload) => {
			if (isAdmin) return forward(payload);
			const isOwnRequest = payload.requesterId === userId;
			const isOwnNotification = (payload.notificationForUserIds ?? []).includes(userId);
			if (isOwnRequest || isOwnNotification) return forward(payload);
			// Somebody else's: only request changes, never their notifications.
			if (!wantsAll || payload.notificationForUserIds) return;
			// Read per event, so switching the setting off reaches open streams.
			void getRequestSettingsService()
				.getRequestSettings()
				.then((settings) => {
					if (settings.viewersSeeAllRequests) forward(payload);
				})
				.catch(() => undefined);
		};

		requestStreamEvents.on('requests:refresh', onRefresh);
		return () => {
			requestStreamEvents.off('requests:refresh', onRefresh);
		};
	});
};
