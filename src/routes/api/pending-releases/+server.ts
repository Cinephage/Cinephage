import { z } from 'zod';
import type { RequestHandler } from './$types';
import { parseParams } from '#lib/server/api/validate.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { delayProfileService } from '#lib/server/monitoring/specifications/DelaySpecification.js';

const querySchema = z.object({
	movieId: z.string().min(1).optional(),
	seriesId: z.string().min(1).optional()
});

/**
 * GET /api/pending-releases
 * List the releases that a delay profile holds back, the first one due first.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const filter = parseParams(event.url.searchParams, querySchema);
	return Response.json({ success: true, releases: await delayProfileService.listPending(filter) });
};
