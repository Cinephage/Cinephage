import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	searchLibraryTitles,
	QUICK_SEARCH_DEFAULT_LIMIT,
	QUICK_SEARCH_MAX_LIMIT
} from '#lib/server/library/quick-search.js';
import { createChildLogger } from '#lib/logging/index.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'LibrarySearchApi', logDomain: 'system' });

const querySchema = z.object({
	q: z.string().trim().max(200).default(''),
	limit: z.coerce
		.number()
		.int()
		.min(1)
		.max(QUICK_SEARCH_MAX_LIMIT)
		.default(QUICK_SEARCH_DEFAULT_LIMIT)
});

/**
 * GET /api/library/search?q=<title>&limit=<n>
 * Movies and series in the library whose title matches, for the global
 * search palette. Read-only, so viewers may call it (see hooks.server.ts).
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const parsed = querySchema.safeParse({
		q: event.url.searchParams.get('q') ?? undefined,
		limit: event.url.searchParams.get('limit') ?? undefined
	});
	if (!parsed.success) {
		return Response.json({ error: 'Invalid search parameters' }, { status: 400 });
	}

	try {
		const result = await searchLibraryTitles(
			parsed.data.q,
			parsed.data.limit,
			hiddenLibrariesFor(event.locals.user)
		);
		return Response.json(result);
	} catch (err) {
		logger.error({ err }, 'Library title search failed');
		return Response.json({ error: 'Search failed' }, { status: 500 });
	}
};
