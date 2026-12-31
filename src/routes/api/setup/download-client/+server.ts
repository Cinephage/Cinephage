import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { toFriendlyDownloadClientError } from '#lib/downloadClients/errorMessages.js';
import { connectStackDownloadClient } from '#lib/server/setup/stack-connect.js';

/**
 * POST /api/setup/download-client
 * Connect the download client the installer started beside Cinephage.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const result = await connectStackDownloadClient();
	if (result.success) return Response.json({ success: true });
	return Response.json({ success: false, error: toFriendlyDownloadClientError(result.error) });
};
