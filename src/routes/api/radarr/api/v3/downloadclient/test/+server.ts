import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { testDownloadClientFromArr } from '#lib/server/arr/downloadClients.js';

/** POST /api/radarr/api/v3/downloadclient/test - see downloadClients.ts for what may be tested. */
export const POST: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const result = await testDownloadClientFromArr(await event.request.json().catch(() => null));
	return Response.json(result.body, { status: result.status });
};
