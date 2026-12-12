/**
 * Self-service Emby account linking (username/password - Emby has no Quick
 * Connect equivalent to pair over). Credentials are verified against the
 * server and discarded immediately; only the resulting identity is stored.
 *
 * POST /api/user/media-server/emby-link { serverId, username, password }
 *
 * Auth: any authenticated user; the link is scoped to locals.user.id.
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { parseBody } from '#lib/server/api/validate.js';
import { mediaServerLinkService } from '#lib/server/mediaServerLink/MediaServerLinkService.js';

const bodySchema = z.object({
	serverId: z.string().min(1, 'serverId is required'),
	username: z.string().min(1).max(128),
	password: z.string().min(1).max(256)
});

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) {
		return Response.json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}

	const { serverId, username, password } = await parseBody(request, bodySchema);
	const result = await mediaServerLinkService.linkByPassword(
		locals.user.id,
		serverId,
		username,
		password
	);

	switch (result.outcome) {
		case 'linked':
			return Response.json({ success: true, link: result.link });
		case 'already-linked':
			return Response.json(
				{ success: false, outcome: result.outcome, link: result.link },
				{ status: 409 }
			);
		case 'invalid-credentials':
			return Response.json({ success: false, outcome: result.outcome }, { status: 401 });
		case 'no-server':
			return Response.json({ success: false, outcome: result.outcome }, { status: 404 });
		case 'conflict':
			return Response.json(
				{ success: false, outcome: result.outcome, error: result.message },
				{ status: 409 }
			);
		default:
			return Response.json(
				{ success: false, outcome: result.outcome, error: result.message },
				{ status: 502 }
			);
	}
};
