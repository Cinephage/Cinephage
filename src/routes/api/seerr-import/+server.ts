import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getSeerrImportService,
	seerrImportApplySchema
} from '#lib/server/seerr-import/SeerrImportService.js';

/**
 * POST /api/seerr-import
 * Imports the request history from a copy of Seerr's database, which has to be
 * in the folder import/seerr of the data directory. Running it again adds only
 * what is new, and names requests still shown by their TMDB number. With
 * includePlexTokens it also links watchlists, switched off; keepWatchlistSetting
 * switches on those their owner had on in Seerr.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { file, ...options } = await parseBody(event.request, seerrImportApplySchema);
	const report = await getSeerrImportService().apply(file, options);
	return Response.json({ success: true, report });
};
