import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getCleanupService } from '#lib/server/cleanup/CleanupService.js';
import { cleanupCriteriaSchema } from '#lib/shared/cleanup.js';

/**
 * POST /api/library/cleanup/preview
 * What a rule would match today, and what of it would be left alone. Deletes
 * nothing.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const criteria = await parseBody(event.request, cleanupCriteriaSchema);
	try {
		return Response.json({ success: true, matches: await getCleanupService().preview(criteria) });
	} catch (error) {
		// A media server or a torrent client that does not answer: a run would stop too.
		return Response.json(
			{ success: false, error: error instanceof Error ? error.message : String(error) },
			{ status: 502 }
		);
	}
};
