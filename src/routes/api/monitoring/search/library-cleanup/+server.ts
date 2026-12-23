import type { RequestHandler } from './$types';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';

const logger = createChildLogger({
	module: 'MonitoringSearchLibraryCleanupApi',
	logDomain: 'monitoring'
});

/**
 * POST /api/monitoring/search/library-cleanup
 * Run the library cleanup task now.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const result = await monitoringScheduler.runLibraryCleanup();

		return Response.json({
			success: true,
			message: 'Library Cleanup completed',
			result
		});
	} catch (error) {
		logger.error('[API] Failed to run library cleanup', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: 'Failed to run library cleanup',
				message: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
