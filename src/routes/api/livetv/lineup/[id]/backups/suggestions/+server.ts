/** GET /api/livetv/lineup/[id]/backups/suggestions - Channels that could back up a lineup item. */

import type { RequestHandler } from './$types';
import { suggestBackups } from '#lib/server/livetv/lineup/backup-suggestions.js';
import { NotFoundError } from '#lib/errors/index.js';

/** Channels of the same name that could take over when this one does not play */
export const GET: RequestHandler = async ({ params }) => {
	const suggestions = await suggestBackups(params.id);
	if (!suggestions) throw new NotFoundError('Lineup item', params.id);
	return Response.json({ success: true, suggestions });
};
