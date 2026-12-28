import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { isAppError } from '#lib/errors/index.js';
import {
	addPlaylistItems,
	removePlaylistItem,
	reorderPlaylistItems
} from '#lib/server/music/playlists.js';

const trackIdsSchema = z.object({
	trackIds: z.array(z.string().min(1)).max(500)
});

function fail(error: unknown): Response {
	if (isAppError(error)) {
		return Response.json(
			{ error: error.message, errorCode: error.code },
			{ status: error.statusCode }
		);
	}
	throw error;
}

async function readTrackIds(request: Request): Promise<{ trackIds: string[] } | Response> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}
	const parsed = trackIdsSchema.safeParse(body);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid items payload',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}
	return parsed.data;
}

/** POST /api/music/playlists/[id]/items - append tracks (existing and unknown ids skipped). */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const input = await readTrackIds(event.request);
	if (input instanceof Response) return input;

	try {
		const playlist = addPlaylistItems(event.locals.user!.id, event.params.id, input.trackIds);
		return Response.json({ success: true, playlist });
	} catch (error) {
		return fail(error);
	}
};

/** PATCH /api/music/playlists/[id]/items - reorder the existing tracks. */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const input = await readTrackIds(event.request);
	if (input instanceof Response) return input;

	try {
		const playlist = reorderPlaylistItems(event.locals.user!.id, event.params.id, input.trackIds);
		return Response.json({ success: true, playlist });
	} catch (error) {
		return fail(error);
	}
};

/** DELETE /api/music/playlists/[id]/items?position=N | ?trackId=… - remove one item. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const positionRaw = event.url.searchParams.get('position');
	const trackId = event.url.searchParams.get('trackId') ?? undefined;
	const target: { position?: number; trackId?: string } = {};
	if (positionRaw !== null) {
		const position = Number(positionRaw);
		if (!Number.isInteger(position) || position < 0) {
			return Response.json({ error: 'position must be a non-negative integer' }, { status: 400 });
		}
		target.position = position;
	}
	if (trackId) target.trackId = trackId;
	if (target.position === undefined && !target.trackId) {
		return Response.json({ error: 'position or trackId is required' }, { status: 400 });
	}

	try {
		const playlist = removePlaylistItem(event.locals.user!.id, event.params.id, target);
		return Response.json({ success: true, playlist });
	} catch (error) {
		return fail(error);
	}
};
