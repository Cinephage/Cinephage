/** GET /api/playback/capabilities - feature detection for the player. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { listBuiltInProfiles } from '#lib/server/playback/device-profile.js';
import { getFfmpegCapabilities, getFfmpegPath } from '#lib/server/playback/ffmpeg.js';
import { resolveTranscodeAcceleration } from '#lib/server/playback/hardware-accel.js';
import { getPlaybackSettings } from '#lib/server/settings/playback.js';

/** Playback capabilities available to the signed-in client */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const [ffmpeg, settings] = await Promise.all([getFfmpegCapabilities(), getPlaybackSettings()]);
	// Report what transcodes will really use: the same live encode probe the
	// manager runs, cached for five minutes by resolveTranscodeAcceleration.
	// A hardcoded false told players hardware acceleration was unavailable.
	const acceleration = ffmpeg.available
		? await resolveTranscodeAcceleration(getFfmpegPath(), {
				mode: settings.transcodeAcceleration ?? 'auto',
				gpuIndex: settings.transcodeGpuIndex ?? 0,
				vaapiDevice: settings.transcodeVaapiDevice
			})
		: null;
	return Response.json({
		protocolVersions: ['v1'],
		modes: ['direct', 'remux', 'transcode'],
		features: {
			remux: ffmpeg.available,
			transcode: ffmpeg.available,
			hardwareAcceleration: acceleration !== null,
			videoEncoder: acceleration?.encoder ?? 'software',
			ffmpeg: ffmpeg.available,
			ffmpegVersion: ffmpeg.version,
			enabled: settings.enabled,
			maxConcurrentJobs: settings.maxConcurrentJobs,
			chapters: true,
			trickplay: settings.trickplayEnabled
		},
		profiles: listBuiltInProfiles(),
		serverTime: new Date().toISOString()
	});
};
