import { z } from 'zod';
import type { RequestHandler } from './$types';
import { assertFound, parseParams } from '#lib/server/api/validate.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { blocklistService } from '#lib/server/monitoring/specifications/BlocklistSpecification.js';
import { delayProfileService } from '#lib/server/monitoring/specifications/DelaySpecification.js';

const querySchema = z.object({ blocklist: z.enum(['true', 'false']).optional() });

/**
 * DELETE /api/pending-releases/:id
 * Stop holding a release. A later search may find it again, unless
 * `?blocklist=true` blocks it as well.
 */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { blocklist } = parseParams(event.url.searchParams, querySchema);
	const release = assertFound(
		await delayProfileService.getPendingRelease(event.params.id),
		'Pending release',
		event.params.id
	);

	if (blocklist === 'true') {
		blocklistService.addToBlocklist(
			{
				title: release.title,
				infoHash: release.infoHash ?? undefined,
				indexerId: release.indexerId ?? undefined,
				quality: release.quality ?? undefined,
				size: release.size ?? undefined,
				protocol: release.protocol
			},
			{
				movieId: release.movieId ?? undefined,
				seriesId: release.seriesId ?? undefined,
				episodeIds: release.episodeIds ?? undefined,
				reason: 'manual',
				message: 'Manually blocklisted while it was held by a delay profile'
			}
		);
	}
	await delayProfileService.markAsExpired(release.id);

	return Response.json({ success: true });
};
