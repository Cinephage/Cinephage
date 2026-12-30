/** GET /api/time - server clock sample for client-side drift/offset estimation. */

import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const receiveTime = Date.now();
	const respondTime = Date.now();
	return Response.json({ receiveTime, respondTime });
};
