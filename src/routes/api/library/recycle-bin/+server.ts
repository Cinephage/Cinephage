import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getRecycleBinUsage, purgeAllRecycleBins } from '#lib/server/library/recycle-bin.js';

/**
 * GET /api/library/recycle-bin
 * How many files the recycle bins hold, and their total size.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, ...(await getRecycleBinUsage()) });
};

/**
 * DELETE /api/library/recycle-bin
 * Empty the recycle bins of every writable root folder, whatever the retention.
 */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const result = await purgeAllRecycleBins({ olderThanDays: null });
	return Response.json({ success: true, ...result });
};
