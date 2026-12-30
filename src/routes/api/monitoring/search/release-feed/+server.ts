import type { RequestHandler } from './$types';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';

const logger = createChildLogger({
	module: 'MonitoringSearchReleaseFeedApi',
	logDomain: 'monitoring'
});

/**
 * POST /api/monitoring/search/release-feed
 * Manually trigger release feed sync
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const result = await monitoringScheduler.runReleaseFeedSync();

		return Response.json({
			success: true,
			message: 'Release feed sync completed',
			result
		});
	} catch (error) {
		logger.error(
			'[API] Failed to run release feed sync',
			error instanceof Error ? error : undefined
		);
		return Response.json(
			{
				success: false,
				error: 'Failed to run release feed sync',
				message: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
