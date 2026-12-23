import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { playbackSettingsSchema } from '#lib/validation/schemas.js';
import { parseBody } from '#lib/server/api/validate.js';
import { clearAccelerationProbeCache } from '#lib/server/playback/hardware-accel.js';
import {
	getPlaybackSettings,
	setPlaybackSettings,
	invalidatePlaybackSettingsCache,
	resolveTranscodeRoot,
	resolveTrickplayRoot
} from '#lib/server/settings/playback.js';

/** Read global playback settings */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const data = await getPlaybackSettings();
	return Response.json({
		success: true,
		...data,
		resolvedTempDir: resolveTranscodeRoot(data),
		resolvedTrickplayDir: resolveTrickplayRoot()
	});
};

/** Update global playback settings */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const parsed = await parseBody(event.request, playbackSettingsSchema);
	const saved = await setPlaybackSettings(parsed);
	invalidatePlaybackSettingsCache();
	// Saving is also how an admin has the graphics card looked for again.
	clearAccelerationProbeCache();

	return Response.json({
		success: true,
		...saved,
		resolvedTempDir: resolveTranscodeRoot(saved),
		resolvedTrickplayDir: resolveTrickplayRoot()
	});
};
