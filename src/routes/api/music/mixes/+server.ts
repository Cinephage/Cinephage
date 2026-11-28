import type { RequestHandler } from './$types.js';
import { requireAdmin, requireAuth } from '#lib/server/auth/authorization.js';
import {
	deliverStoredMixes,
	listMixes,
	loadMixCandidates,
	readMixSettings,
	regenerateDailyMixes
} from '#lib/server/music/mixes/service.js';

/** GET /api/music/mixes - today's mixes, the options behind them, the candidate count. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	return Response.json({
		success: true,
		mixes: listMixes(),
		settings: readMixSettings(),
		playableTracks: loadMixCandidates().length
	});
};

/** POST /api/music/mixes - `{ action: 'regenerate' | 'deliver' }`. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = (await event.request.json().catch(() => ({}))) as { action?: string };

	if (body.action === 'deliver') {
		const result = await deliverStoredMixes();
		return Response.json({ success: true, ...result });
	}

	const result = await regenerateDailyMixes({ force: true });
	return Response.json({ success: true, ...result, mixes: result.mixes });
};
