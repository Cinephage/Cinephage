/**
 * GET /api/playback/trickplay/<kind>/<fileId>/<sheet> - one sprite sheet JPEG.
 *
 * Serves only files listed in the cached manifest for that library file, so
 * the route can never read arbitrary paths. Viewer-readable with cookies.
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getTrickplayService } from '#lib/server/playback/trickplay.js';
import { parseTrickplaySheetName } from '#lib/server/playback/trickplay-layout.js';

const kindSchema = z.enum(['movie', 'episode']);

/** Fetch a trickplay scrub-preview sprite sheet */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const kindParsed = kindSchema.safeParse(event.params.kind);
	const { fileId, sheet } = event.params;
	if (!kindParsed.success || !fileId || parseTrickplaySheetName(sheet) === null) {
		return Response.json({ error: 'Preview not found' }, { status: 404 });
	}

	const data = await getTrickplayService().readSheet(kindParsed.data, fileId, sheet);
	if (!data) {
		return Response.json({ error: 'Preview not found' }, { status: 404 });
	}
	return new Response(new Uint8Array(data), {
		headers: {
			'content-type': 'image/jpeg',
			'content-length': String(data.length),
			'cache-control': 'private, max-age=3600'
		}
	});
};
