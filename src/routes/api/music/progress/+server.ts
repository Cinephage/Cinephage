/**
 * GET/POST/DELETE /api/music/progress - per-user music listening state.
 *
 * GET    ?trackId=…  → { progress: MusicProgressView | null }
 * POST   { trackId, positionSec, durationSec, completed?, clientSessionId?, seq?, event? }
 *                     → { progress, stale }
 * DELETE ?trackId=…  → { cleared: true }
 *
 * Rows are keyed by the authenticated user; a viewer reads, reports and clears
 * only their own rows.
 */
import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	clearMusicProgress,
	getMusicProgress,
	saveMusicProgress
} from '#lib/server/music/listening.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'MusicProgress', logDomain: 'streams' });

const reportSchema = z.object({
	trackId: z.string().min(1),
	positionSec: z.number().min(0).max(604_800),
	durationSec: z.number().min(0).max(604_800),
	completed: z.boolean().optional(),
	clientSessionId: z.string().min(1).max(128).optional(),
	seq: z.number().int().min(0).optional(),
	event: z.enum(['play', 'progress', 'complete']).optional()
});

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const trackId = event.url.searchParams.get('trackId') ?? '';
	if (!trackId) return Response.json({ error: 'trackId is required' }, { status: 400 });

	const progress = getMusicProgress(event.locals.user!.id, trackId);
	return Response.json({ progress });
};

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
				error: 'Invalid music progress',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}

	try {
		const result = saveMusicProgress(event.locals.user!.id, parsed.data);
		return Response.json(result);
	} catch (error) {
		logger.error(
			{ err: error instanceof Error ? error : undefined, trackId: parsed.data.trackId },
			'[API] Failed to save music progress'
		);
		return Response.json({ error: 'Failed to save music progress' }, { status: 500 });
	}
};

export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const trackId = event.url.searchParams.get('trackId') ?? '';
	if (!trackId) return Response.json({ error: 'trackId is required' }, { status: 400 });

	clearMusicProgress(event.locals.user!.id, trackId);
	return Response.json({ cleared: true });
};
