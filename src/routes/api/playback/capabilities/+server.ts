/** GET /api/playback/capabilities - feature detection for the player. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { listBuiltInProfiles } from '#lib/server/playback/device-profile.js';
import { getFfmpegCapabilities } from '#lib/server/playback/ffmpeg.js';
import { getPlaybackSettings } from '#lib/server/settings/playback.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const [ffmpeg, settings] = await Promise.all([getFfmpegCapabilities(), getPlaybackSettings()]);
	return Response.json({
		protocolVersions: ['v1'],
		modes: ['direct', 'remux', 'transcode'],
		features: {
			remux: ffmpeg.available,
			transcode: ffmpeg.available,
			hardwareAcceleration: false,
			ffmpeg: ffmpeg.available,
			ffmpegVersion: ffmpeg.version,
			enabled: settings.enabled,
			maxConcurrentJobs: settings.maxConcurrentJobs
		},
		profiles: listBuiltInProfiles(),
		serverTime: new Date().toISOString()
	});
};
