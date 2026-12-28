import type { RequestHandler } from './$types';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';

const logger = createChildLogger({
	module: 'MonitoringSearchMusicLoudnessApi',
	logDomain: 'monitoring'
});

/** POST /api/monitoring/search/music-loudness - run the loudness pass now. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const result = await monitoringScheduler.runMusicLoudness();

		return Response.json({
			success: true,
			message: 'Music loudness analysis completed',
			result
		});
	} catch (error) {
		logger.error(
			'[API] Failed to analyse music loudness',
			error instanceof Error ? error : undefined
		);
		return Response.json(
			{
				success: false,
				error: 'Failed to analyse music loudness',
				message: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
