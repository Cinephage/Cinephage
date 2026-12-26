import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { checkMetadataKey } from '#lib/server/setup/metadata-key.js';
import { tmdbApiKeySchema } from '#lib/validation/schemas.js';

const metadataSchema = z.object({ apiKey: z.string().trim().max(256) });

/**
 * POST /api/setup/metadata
 * Try a TMDB key before it is saved.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { apiKey } = await parseBody(event.request, metadataSchema);
	if (!tmdbApiKeySchema.safeParse(apiKey).success) {
		return Response.json({ success: true, result: 'malformed' });
	}
	return Response.json({ success: true, result: await checkMetadataKey(apiKey) });
};
