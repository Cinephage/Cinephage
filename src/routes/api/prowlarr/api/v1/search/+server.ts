import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { serverOrigin } from '#lib/server/arr/prowlarr/links.js';
import { searchAll, searchSchema, toReleaseResource } from '#lib/server/arr/prowlarr/search.js';

/**
 * GET /api/prowlarr/api/v1/search?query=...&indexerIds=...&categories=...
 * Search the indexers by text and return releases as Prowlarr does. Without
 * `indexerIds` every indexer is asked; -1 stands for all Usenet ones and -2 for
 * all torrent ones.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const { searchParams } = event.url;
	const search = searchSchema.safeParse({
		query: searchParams.get('query') ?? undefined,
		indexerIds: searchParams.getAll('indexerIds'),
		categories: searchParams.getAll('categories'),
		limit: searchParams.get('limit') || undefined,
		offset: searchParams.get('offset') || undefined
	});
	if (!search.success) {
		return Response.json({ message: z.prettifyError(search.error) }, { status: 400 });
	}

	const origin = serverOrigin(event);
	const { apiKey } = event.locals;
	return Response.json(
		(await searchAll(search.data)).map((found) => toReleaseResource(found, origin, apiKey))
	);
};
