import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { listGraphicsCards } from '#lib/server/playback/graphics-cards.js';
import { resolveConfiguredAcceleration } from '#lib/server/playback/hardware-accel.js';
import { getPlaybackSettings } from '#lib/server/settings/playback.js';
import type { GraphicsCardsResponse } from '#lib/types/playback.js';

/** Graphics cards of the server, and the one that converts video with the saved settings */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const settings = await getPlaybackSettings();
	const [cards, using] = await Promise.all([
		listGraphicsCards(settings),
		resolveConfiguredAcceleration(settings)
	]);
	const id = using?.encoder === 'nvenc' ? String(using.gpuIndex) : using?.device;
	const active = using && id !== undefined ? { encoder: using.encoder, id } : null;
	const body: GraphicsCardsResponse = { success: true, cards, active };
	return Response.json(body);
};
