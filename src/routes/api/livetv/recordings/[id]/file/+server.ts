/**
 * GET /api/livetv/recordings/[id]/file - Download a recording, also while it is being made
 */

import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { RequestHandler } from './$types';
import { NotFoundError } from '#lib/errors/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { getRecordingService } from '#lib/server/livetv/recording/RecordingService.js';
import { serveLocalFile } from '#lib/server/streaming/local-file.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const path = getRecordingService().filePath(event.params.id);
	const file = await stat(path).catch(() => null);
	if (!file) throw new NotFoundError('File', event.params.id);

	const response = serveLocalFile(event.request, {
		absolutePath: path,
		size: file.size,
		contentType: 'video/mp2t'
	});
	response.headers.set(
		'Content-Disposition',
		`attachment; filename*=UTF-8''${encodeURIComponent(basename(path))}`
	);
	return response;
};
