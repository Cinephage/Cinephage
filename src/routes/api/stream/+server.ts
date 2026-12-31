/** GET /api/stream?device=<key> - the single SSE stream for a device. */

import type { RequestHandler } from './$types.js';
import { createSSEStream } from '#lib/server/sse.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { broadcastDevices, listDeviceViews, requireDevice } from '#lib/server/devices/service.js';
import { hub } from '#lib/server/realtime/hub.js';
import { getPlaybackContextService } from '#lib/server/playback/context/index.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const resolved = await requireDevice(event, { allowQuery: true });
	if ('response' in resolved) return resolved.response;
	const device = resolved.device;
	const userId = event.locals.user!.id;

	return createSSEStream(
		async (send) => {
			const registration = hub.register({ userId, deviceId: device.id, send });
			const devices = await listDeviceViews(userId, device.id);
			const playbacks = getPlaybackContextService().listPlaybacks(userId);
			send('hello', {
				serverTime: Date.now(),
				deviceId: device.id,
				devices,
				playbacks
			});
			await broadcastDevices(userId).catch(() => {});

			return () => {
				hub.remove(registration.id);
				if (!hub.isOnline(device.id)) {
					try {
						getPlaybackContextService().deviceOffline(device.id);
					} catch {
						// Device offline cleanup is best effort.
					}
				}
				void broadcastDevices(userId).catch(() => {});
			};
		},
		{ heartbeatInterval: 15000 }
	);
};
