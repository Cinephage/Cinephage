import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getSeerrImportService,
	seerrImportSchema
} from '#lib/server/seerr-import/SeerrImportService.js';

/**
 * POST /api/seerr-import/preview
 * What importing the request history would do. Changes nothing.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { file } = await parseBody(event.request, seerrImportSchema);
	return Response.json({ success: true, report: await getSeerrImportService().preview(file) });
};
