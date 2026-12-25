/**
 * POST /api/livetv/recordings/[id]/stop - End a recording now, and keep what it has
 */

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getRecordingService } from '#lib/server/livetv/recording/RecordingService.js';

export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	await getRecordingService().stopRecording(event.params.id);
	return Response.json({ success: true });
};
