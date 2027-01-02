/**
 * GET/POST/DELETE /api/playback/progress - per-user watch state.
 *
 * GET    ?kind=movie&fileId=…  → { progress: PlaybackProgressView | null }
 * POST   { kind?, fileId, positionSec, durationSec, completed?, clientSessionId?, seq? }
 *                               → { progress, stale }
 * DELETE ?kind=movie&fileId=…  → { cleared: true }
 *
 * Every row is keyed by the authenticated user; the viewer allowlist lets a
 * viewer read, report and clear only its own progress.
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	clearPlaybackProgress,
	getPlaybackProgress,
	listSeriesProgress,
	playbackFileExists,
	savePlaybackProgress
} from '#lib/server/playback/progress.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'PlaybackProgress', logDomain: 'streams' });

const kindSchema = z.enum(['movie', 'episode']);

const reportSchema = z.object({
	kind: kindSchema.default('movie'),
	fileId: z.string().min(1),
	positionSec: z.number().min(0).max(604_800),
	durationSec: z.number().min(0).max(604_800),
	completed: z.boolean().optional(),
	clientSessionId: z.string().min(1).max(128).optional(),
	seq: z.number().int().min(0).optional()
});

/** Read playback progress for the signed-in user */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const seriesId = event.url.searchParams.get('seriesId');
	if (seriesId) {
		const items = await listSeriesProgress(event.locals.user!.id, seriesId);
		return Response.json({ items });
	}

	const kindParsed = kindSchema.safeParse(event.url.searchParams.get('kind') ?? 'movie');
	const fileId = event.url.searchParams.get('fileId') ?? '';
	if (!kindParsed.success || !fileId) {
		return Response.json({ error: 'kind and fileId are required' }, { status: 400 });
	}
	const progress = await getPlaybackProgress(event.locals.user!.id, kindParsed.data, fileId);
	return Response.json({ progress });
};

/** Report playback progress for the signed-in user */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	let rawBody: unknown;
	try {
		rawBody = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}
	const parsed = reportSchema.safeParse(rawBody);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid playback progress',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}
	const body = parsed.data;

	try {
		if (!(await playbackFileExists(body.kind, body.fileId))) {
			return Response.json({ error: 'File not found', code: 'FILE_NOT_FOUND' }, { status: 404 });
		}
		const result = await savePlaybackProgress(event.locals.user!.id, body);
		return Response.json(result);
	} catch (error) {
		logger.error(
			{ err: error instanceof Error ? error : undefined, fileId: body.fileId },
			'[API] Failed to save playback progress'
		);
		return Response.json({ error: 'Failed to save playback progress' }, { status: 500 });
	}
};

/** Clear the signed-in user's watch state for a file (mark as not watched) */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const kindParsed = kindSchema.safeParse(event.url.searchParams.get('kind') ?? 'movie');
	const fileId = event.url.searchParams.get('fileId') ?? '';
	if (!kindParsed.success || !fileId) {
		return Response.json({ error: 'kind and fileId are required' }, { status: 400 });
	}
	try {
		await clearPlaybackProgress(event.locals.user!.id, kindParsed.data, fileId);
		return Response.json({ cleared: true });
	} catch (error) {
		logger.error(
			{ err: error instanceof Error ? error : undefined, fileId },
			'[API] Failed to clear playback progress'
		);
		return Response.json({ error: 'Failed to clear playback progress' }, { status: 500 });
	}
};
