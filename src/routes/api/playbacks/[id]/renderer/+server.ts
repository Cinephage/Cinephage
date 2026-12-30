/** POST /api/playbacks/{id}/renderer - renderer status reports (facts, not intents). */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { requireDevice } from '#lib/server/devices/service.js';
import {
	getPlaybackContextService,
	playbackErrorResponse,
	MAX_SECONDS
} from '#lib/server/playback/context/index.js';

const reportSchema = z.object({
	status: z.enum(['ready', 'buffering', 'ended', 'failed', 'heartbeat']),
	positionSec: z.number().optional(),
	when: z.number().optional(),
	isPlaying: z.boolean().optional(),
	entryId: z.string().optional(),
	durationSec: z.number().min(0).max(MAX_SECONDS).optional(),
	error: z.string().optional(),
	pingMs: z.number().optional()
});

export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const resolved = await requireDevice(event);
	if ('response' in resolved) return resolved.response;

	let rawBody: unknown;
	try {
		rawBody = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body', code: 'VALIDATION_ERROR' }, { status: 400 });
	}
	const parsed = reportSchema.safeParse(rawBody);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid renderer report',
				code: 'VALIDATION_ERROR',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}

	try {
		const playback = getPlaybackContextService().reportRenderer(event.params.id, parsed.data, {
			userId: event.locals.user!.id,
			deviceId: resolved.device.id
		});
		return Response.json({ playback });
	} catch (error) {
		return playbackErrorResponse(error);
	}
};
