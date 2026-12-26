import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { connectStackMediaServer } from '#lib/server/setup/stack-connect.js';

/**
 * POST /api/setup/media-server
 * Configure and connect the media server the installer started beside Cinephage.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(await connectStackMediaServer());
};
