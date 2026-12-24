import type { RequestHandler } from './$types';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';

const logger = createChildLogger({
	module: 'MonitoringSearchWatchlistSyncApi',
	logDomain: 'monitoring'
});

/**
 * POST /api/monitoring/search/watchlist-sync
 * Run the watchlist sync task now.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const result = await monitoringScheduler.runWatchlistSync();

		return Response.json({
			success: true,
			message: 'Watchlist Sync completed',
			result
		});
	} catch (error) {
		logger.error('[API] Failed to run watchlist sync', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: 'Failed to run watchlist sync',
				message: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
