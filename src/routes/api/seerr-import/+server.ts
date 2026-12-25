import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getSeerrImportService,
	seerrImportSchema
} from '#lib/server/seerr-import/SeerrImportService.js';

/**
 * POST /api/seerr-import
 * Imports the request history from a copy of Seerr's database, which has to be
 * in the folder import/seerr of the data directory. Running it again adds only
 * what is new, and names requests still shown by their TMDB number.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { file } = await parseBody(event.request, seerrImportSchema);
	return Response.json({ success: true, report: await getSeerrImportService().apply(file) });
};
