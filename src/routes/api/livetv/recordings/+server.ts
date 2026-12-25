/**
 * GET /api/livetv/recordings - What is, will be and was recorded, the rules, and the settings
 * POST /api/livetv/recordings - Record a programme of the guide, or a channel between two times
 */

import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getRecordingService } from '#lib/server/livetv/recording/RecordingService.js';
import { recordingRequestSchema } from '#lib/shared/recordings.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	return Response.json(getRecordingService().overview());
};

export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const service = getRecordingService();
	service.schedule(await parseBody(event.request, recordingRequestSchema));
	return Response.json(service.overview(), { status: 201 });
};
