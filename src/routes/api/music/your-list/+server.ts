/**
 * GET /api/music/your-list - the signed-in user's personal music list preview.
 *
 * Read-only: a stats block plus unknown songs, artists and albums with their
 * reason and score. Adding anything is the companion POST.
 */
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { getPersonalListPreview } from '#lib/server/music/personal-list.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'MusicYourListApi', logDomain: 'system' });

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	try {
		const preview = await getPersonalListPreview(event.locals.user!.id);
		return Response.json({ success: true, ...preview });
	} catch (error) {
		logger.error(
			{ err: error instanceof Error ? error : undefined },
			'[API] Failed to build the personal music list'
		);
		return Response.json({ error: 'Could not build the music list' }, { status: 500 });
	}
};
