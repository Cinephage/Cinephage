import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { readMixSettings, writeMixSettings } from '#lib/server/music/mixes/service.js';

/** GET /api/music/mixes/settings - the options the engine is currently using. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	return Response.json({ success: true, settings: readMixSettings() });
};

const settingsSchema = z
	.object({
		enabled: z.boolean().optional(),
		deliver: z.boolean().optional(),
		mixCount: z.number().int().min(1).max(12).optional(),
		tracksPerMix: z.number().int().min(5).max(100).optional(),
		familiarShare: z.number().min(0).max(1).optional(),
		novelShare: z.number().min(0).max(1).optional(),
		exploreShare: z.number().min(0).max(1).optional(),
		maxTracksPerArtist: z.number().int().min(1).max(50).optional()
	})
	.strict();

/** PATCH /api/music/mixes/settings - change the limits; the next run uses them. */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await parseBody(event.request, settingsSchema);
	return Response.json({ success: true, settings: writeMixSettings(body) });
};
