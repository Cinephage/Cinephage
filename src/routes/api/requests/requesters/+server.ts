/**
 * GET /api/requests/requesters - everybody who has filed a request, for the
 * requester filter of the request list.
 *
 * Auth: admin only. The viewer allowlist admits GET under /api/requests/, so
 * the role check here is what keeps the roster from viewers.
 */

import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getRequestService } from '#lib/server/requests/RequestService.js';

/** The users who made requests. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({
		success: true,
		requesters: await getRequestService().listRequesters()
	});
};
