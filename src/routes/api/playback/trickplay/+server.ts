/**
 * GET /api/playback/trickplay?kind=movie&fileId=… - scrub-preview metadata.
 *
 * Returns the sprite grid layout plus sheet URLs. The first request for a
 * file without cached previews queues a generation job and answers
 * `{ available: false, state: 'pending', retryAfterSec }`; poll until ready.
 * Viewer-readable (same read surface as playback negotiation).
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	isStreamShortcut,
	resolveLocalLibraryFile
} from '#lib/server/library/local-file-resolver.js';
import { getTrickplayService } from '#lib/server/playback/trickplay.js';
import { createChildLogger } from '#lib/logging/index.js';
import { hiddenLibrariesFor, isFileHidden } from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'TrickplayApi', logDomain: 'streams' });
const kindSchema = z.enum(['movie', 'episode']);

/** Trickplay capability and metadata status */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const kindParsed = kindSchema.safeParse(event.url.searchParams.get('kind') ?? 'movie');
	const fileId = event.url.searchParams.get('fileId') ?? '';
	if (!kindParsed.success || !fileId) {
		return Response.json({ error: 'kind and fileId are required' }, { status: 400 });
	}

	try {
		const file = isFileHidden(kindParsed.data, fileId, hiddenLibrariesFor(event.locals.user))
			? null
			: await resolveLocalLibraryFile(kindParsed.data, fileId);
		if (!file) {
			return Response.json({ error: 'File not found', code: 'FILE_NOT_FOUND' }, { status: 404 });
		}
		if (isStreamShortcut(file)) {
			return Response.json(
				{
					error: 'Stream placeholders are not previewed locally',
					code: 'NOT_LOCAL_FILE'
				},
				{ status: 409 }
			);
		}
		const info = await getTrickplayService().getTrickplay(file);
		return Response.json(info, { headers: { 'cache-control': 'no-store' } });
	} catch (error) {
		logger.error(
			{ err: error instanceof Error ? error : undefined, fileId },
			'[API] Failed to load trickplay previews'
		);
		return Response.json(
			{ error: 'Failed to load trickplay previews', code: 'TRICKPLAY_FAILED' },
			{ status: 500 }
		);
	}
};
