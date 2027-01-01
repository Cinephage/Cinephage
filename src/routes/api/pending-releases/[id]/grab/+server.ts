import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { grabPendingReleaseNow } from '#lib/server/monitoring/tasks/PendingReleaseTask.js';
import { redactText } from '#lib/server/utils/urlSecurity.js';

const STATUS = { not_waiting: 404, rejected: 422, failed: 500 } as const;

/**
 * POST /api/pending-releases/:id/grab
 * Download a held release now instead of waiting for its delay to end. One that
 * cannot be downloaded goes on waiting.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const result = await grabPendingReleaseNow(event.params.id);
	if (result.outcome !== 'grabbed') {
		return Response.json(
			{ success: false, error: redactText(result.reason) },
			{ status: STATUS[result.outcome] }
		);
	}
	return Response.json({ success: true });
};
