/**
 * POST /api/playback/trickplay/generate - build missing/stale scrub previews
 * for every local movie and episode file. Registered as the
 * "Generate Trickplay Previews" manual maintenance task; admin only.
 */

import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { generateLibraryTrickplay } from '#lib/server/playback/trickplay-library.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'TrickplayGenerateApi', logDomain: 'streams' });

export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	try {
		const force = event.url.searchParams.get('force') === 'true';
		const result = await generateLibraryTrickplay({ force });
		return Response.json({
			success: result.success,
			itemsProcessed: result.total,
			updated: result.generated,
			total: result.total,
			generated: result.generated,
			skipped: result.skipped,
			failed: result.failed,
			errors: result.errors
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		logger.error(
			{ err: error instanceof Error ? error : undefined },
			'[API] Trickplay generation failed'
		);
		return Response.json({ success: false, error: message }, { status: 500 });
	}
};
