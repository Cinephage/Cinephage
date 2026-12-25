/**
 * DELETE /api/livetv/recordings/[id] - Cancel a recording, or delete it with its file
 */

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getRecordingService } from '#lib/server/livetv/recording/RecordingService.js';

export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	await getRecordingService().remove(event.params.id);
	return Response.json({ success: true });
};
