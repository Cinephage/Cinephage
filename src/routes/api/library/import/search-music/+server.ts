import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { buildMusicMatches } from '#lib/server/music/library-match.js';
import type { ManualImportMatch } from '#lib/server/library/manual-import-service.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LibraryImportSearchMusicApi', logDomain: 'scans' });

const searchSchema = z.object({
	query: z.string().min(1)
});

export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const parsed = searchSchema.safeParse({
		query: event.url.searchParams.get('query') ?? undefined
	});
	if (!parsed.success) {
		return Response.json(
			{ success: false, error: 'Validation failed', details: parsed.error.flatten() },
			{ status: 400 }
		);
	}

	try {
		// A single free-text box, unlike the folder-based auto-detect which
		// already knows a parsed artist separate from a parsed album. Two
		// independent interpretations - query-as-album-title (any artist, hits
		// the library then the Deezer catalog) and query-as-artist-name (library
		// only, since there's no catalog-artist fallback in this flow) - then
		// merge and dedupe by identity, so an artist-named library row still
		// surfaces even when nothing matched the query as an album.
		const query = parsed.data.query;
		const [albumLean, artistLean] = await Promise.all([
			buildMusicMatches(null, query),
			buildMusicMatches(query, null)
		]);
		const seen = new Set<string>();
		const results = [...albumLean, ...artistLean].filter((match) => {
			const key = JSON.stringify(match.musicId);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		}) satisfies ManualImportMatch[];
		return Response.json({ success: true, results });
	} catch (error) {
		logger.error(
			'[API] Manual import music search failed',
			error instanceof Error ? error : undefined
		);
		return Response.json({ success: false, error: 'Search failed' }, { status: 500 });
	}
};
