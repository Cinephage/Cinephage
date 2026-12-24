/**
 * PUT /api/livetv/recordings/settings - Where recordings go, and the minutes around a programme
 */

import type { RequestHandler } from './$types';
import { ValidationError } from '#lib/errors/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { getRootFolderService } from '#lib/server/downloadClients/RootFolderService.js';
import { setRecordingSettings } from '#lib/server/livetv/recording/settings.js';
import { recordingSettingsSchema } from '#lib/shared/recordings.js';

export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const settings = await parseBody(event.request, recordingSettingsSchema);
	if (settings.folder) {
		// Also refuses a folder inside a library, where recordings would show up as unmatched files.
		const { valid, error } = await getRootFolderService().validatePath(settings.folder);
		if (!valid) throw new ValidationError(error ?? 'This folder cannot be used');
	}
	setRecordingSettings(settings);
	return Response.json({ success: true });
};
