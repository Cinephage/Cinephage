import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { isAppError } from '#lib/errors/index.js';
import { deletePlaylist, getPlaylist, updatePlaylist } from '#lib/server/music/playlists.js';

const patchSchema = z
	.object({
		name: z.string().min(1).max(200).optional(),
		description: z.string().max(1000).nullable().optional(),
		/** Replace a smart playlist's rule (validated by playlist-rules.ts). */
		rule: z.unknown().optional()
	})
	.refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update' });

function fail(error: unknown): Response {
	if (isAppError(error)) {
		return Response.json(
			{ error: error.message, errorCode: error.code },
			{ status: error.statusCode }
		);
	}
	throw error;
}

/** GET /api/music/playlists/[id] - one owned playlist with its ordered items. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	try {
		return Response.json({
			success: true,
			playlist: getPlaylist(event.locals.user!.id, event.params.id)
		});
	} catch (error) {
		return fail(error);
	}
};

/** PATCH /api/music/playlists/[id] - rename or describe. */
export const PATCH: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	let body: unknown;
	try {
		body = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}
	const parsed = patchSchema.safeParse(body);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid playlist update',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}

	try {
		const playlist = updatePlaylist(event.locals.user!.id, event.params.id, parsed.data);
		return Response.json({ success: true, playlist });
	} catch (error) {
		return fail(error);
	}
};

/** DELETE /api/music/playlists/[id] - remove a playlist (items cascade). */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	try {
		deletePlaylist(event.locals.user!.id, event.params.id);
		return Response.json({ success: true });
	} catch (error) {
		return fail(error);
	}
};
