import { z } from 'zod';
import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { startRadio } from '#lib/server/music/mixes/service.js';

const seedSchema = z
	.object({
		trackId: z.string().trim().min(1).nullable().optional(),
		albumId: z.string().trim().min(1).nullable().optional(),
		artistId: z.string().trim().min(1).nullable().optional()
	})
	.strict()
	.refine(
		(value) => Boolean(value.trackId ?? value.albumId ?? value.artistId),
		'One of trackId, albumId or artistId is required'
	);

/** POST /api/music/mixes/radio - build a radio from one track, album or artist. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const seed = await parseBody(event.request, seedSchema);
	const result = await startRadio(seed);

	if (!result.mix) {
		return Response.json(
			{ success: false, error: result.errors[0] ?? 'Could not build that radio' },
			{ status: 400 }
		);
	}

	return Response.json({
		success: true,
		mix: { id: result.mix.id, name: result.mix.name, trackCount: result.mix.trackCount },
		delivered: result.delivered,
		errors: result.errors
	});
};
