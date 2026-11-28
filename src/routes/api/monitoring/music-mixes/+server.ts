import type { RequestHandler } from './$types';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';

const logger = createChildLogger({ module: 'MonitoringMusicMixesApi', logDomain: 'monitoring' });

/** POST /api/monitoring/music-mixes - rebuild the daily mixes now. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const result = await monitoringScheduler.runMusicMixes();
		return Response.json({ success: true, message: 'Music mixes rebuilt', result });
	} catch (error) {
		logger.error('[API] Failed to rebuild music mixes', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: 'Failed to rebuild music mixes',
				message: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
