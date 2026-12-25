/**
 * DELETE /api/livetv/recordings/rules/[id] - Stop recording every airing of a programme
 */

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getRecordingService } from '#lib/server/livetv/recording/RecordingService.js';

export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	getRecordingService().removeRule(event.params.id);
	return Response.json({ success: true });
};
