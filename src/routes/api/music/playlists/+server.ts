import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { isAppError } from '#lib/errors/index.js';
import { createPlaylist, listPlaylists } from '#lib/server/music/playlists.js';

const createSchema = z.object({
	name: z.string().min(1).max(200),
	description: z.string().max(1000).nullable().optional(),
	trackIds: z.array(z.string().min(1)).max(500).optional(),
	/** Smart playlist rule; validated by playlist-rules.ts. */
	rule: z.unknown().optional()
});

/** GET /api/music/playlists - the signed-in user's playlists. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	return Response.json({ success: true, playlists: listPlaylists(event.locals.user!.id) });
};

/** POST /api/music/playlists - create a playlist, optionally seeded with tracks. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	let body: unknown;
	try {
		body = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}
	const parsed = createSchema.safeParse(body);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid playlist',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}

	try {
		const playlist = createPlaylist(event.locals.user!.id, parsed.data);
		return Response.json({ success: true, playlist });
	} catch (error) {
		if (isAppError(error)) {
			return Response.json(
				{ error: error.message, errorCode: error.code },
				{ status: error.statusCode }
			);
		}
		throw error;
	}
};
