import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getArrImportService } from '#lib/server/arr-import/ArrImportService.js';
import { arrImportSchema } from '#lib/shared/arr-import.js';

/**
 * GET /api/arr-import
 * How far the import is, or what the last one did.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json({ success: true, status: getArrImportService().getStatus() });
};

/**
 * POST /api/arr-import
 * Imports what was picked from a Radarr or a Sonarr. Goes on in the background.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const service = getArrImportService();
	await service.start(await parseBody(event.request, arrImportSchema));
	return Response.json({ success: true, status: service.getStatus() }, { status: 202 });
};
