/** GET /api/playback/capabilities - feature detection for the player. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { listBuiltInProfiles } from '#lib/server/playback/device-profile.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	return Response.json({
		protocolVersions: ['v1'],
		modes: ['direct'],
		features: {
			remux: false,
			transcode: false,
			hardwareAcceleration: false
		},
		profiles: listBuiltInProfiles(),
		serverTime: new Date().toISOString()
	});
};
