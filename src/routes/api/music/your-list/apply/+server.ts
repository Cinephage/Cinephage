/**
 * POST /api/music/your-list/apply - add picks from the personal list.
 *
 * Admin only, because the picks land in the one shared library (the same gate
 * as adding an album anywhere else). Runs at most four picks per call and
 * reports what happened to each: added, stream matched, download queued, or
 * why not.
 */
import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { applyPersonalPicks, MAX_PERSONAL_PICKS } from '#lib/server/music/personal-add.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'MusicYourListApi', logDomain: 'system' });

const applySchema = z.object({
	picks: z
		.array(
			z.object({
				kind: z.enum(['song', 'album']),
				releaseGroupMbid: z.string().uuid(),
				title: z.string().trim().min(1).max(300),
				artistName: z.string().trim().max(300).default(''),
				trackTitle: z.string().trim().max(300).nullable().optional()
			})
		)
		.min(1)
		.max(MAX_PERSONAL_PICKS)
});

export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	let rawBody: unknown;
	try {
		rawBody = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}
	const parsed = applySchema.safeParse(rawBody);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid request',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}

	try {
		const outcomes = await applyPersonalPicks(parsed.data.picks);
		return Response.json({ success: true, outcomes });
	} catch (error) {
		logger.error(
			{ err: error instanceof Error ? error : undefined },
			'[API] Failed to apply the personal music list'
		);
		return Response.json({ error: 'Could not apply the list' }, { status: 500 });
	}
};
