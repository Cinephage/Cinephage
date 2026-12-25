import type { RequestHandler } from './$types';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';

const logger = createChildLogger({
	module: 'MonitoringSearchMusicCatalogRefreshApi',
	logDomain: 'monitoring'
});

/** POST /api/monitoring/search/music-catalog-refresh - refresh the music catalog now. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const result = await monitoringScheduler.runMusicCatalogRefresh();

		return Response.json({
			success: true,
			message: 'Music catalog refreshed',
			result
		});
	} catch (error) {
		logger.error(
			'[API] Failed to refresh the music catalog',
			error instanceof Error ? error : undefined
		);
		return Response.json(
			{
				success: false,
				error: 'Failed to refresh the music catalog',
				message: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
