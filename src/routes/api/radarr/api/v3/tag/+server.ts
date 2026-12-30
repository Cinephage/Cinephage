import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { arrTagSchema, buildTags, createTag } from '#lib/server/arr/tags.js';
import { parseBody } from '#lib/server/api/validate.js';

/** GET /api/radarr/api/v3/tag - the tags created by clients of this API. */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(await buildTags());
};

/** POST /api/radarr/api/v3/tag - create a tag, or get the one with this label. */
export const POST: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const tag = await createTag(await parseBody(event.request, arrTagSchema));
	return Response.json(tag, { status: 201 });
};
