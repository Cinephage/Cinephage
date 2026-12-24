import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getCleanupService } from '#lib/server/cleanup/CleanupService.js';

const keepSchema = z.object({
	kind: z.enum(['movie', 'series']),
	mediaId: z.string().min(1).max(100),
	kept: z.boolean()
});

/**
 * PUT /api/library/cleanup/keep
 * Keeps a movie or a series out of the reach of every rule, or lets it go.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { kind, mediaId, kept } = await parseBody(event.request, keepSchema);
	getCleanupService().setKept(kind, mediaId, kept);
	return Response.json({ success: true });
};
