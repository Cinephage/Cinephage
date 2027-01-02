/**
 * Approve a request. Admin only (the viewer allowlist blocks non-admins
 * before this handler runs). Approval drives the library-add orchestrators
 * and may park in awaiting_target when no writable target exists.
 */

import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getRequestService } from '#lib/server/requests/RequestService.js';
import { parseBody } from '#lib/server/api/validate.js';
import { approvalSchema } from '#lib/server/requests/approval.js';
import { requesterFromLocals, toRequestErrorResponse } from '#lib/server/requests/http.js';

/** Preview the quality and folder choices for a pending video request. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const admin = requesterFromLocals(event.locals);
	if (!admin) return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
	try {
		const review = await getRequestService().reviewApproval(event.params.id, admin);
		return Response.json({ success: true, review });
	} catch (error) {
		return toRequestErrorResponse(error);
	}
};

/** Approve a request, optionally confirming video settings before the first search. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const requester = requesterFromLocals(event.locals);
	if (!requester) {
		return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}

	try {
		const { settings } = event.request.body ? await parseBody(event.request, approvalSchema) : {};
		const approved = await getRequestService().approve(event.params.id, requester, settings);
		return Response.json({ success: true, request: approved });
	} catch (error) {
		return toRequestErrorResponse(error);
	}
};
