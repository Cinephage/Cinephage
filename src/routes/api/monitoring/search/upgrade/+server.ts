import type { RequestHandler } from './$types';
import { monitoringScheduler } from '#lib/server/monitoring/MonitoringScheduler.js';
import { monitoringSearchService } from '#lib/server/monitoring/search/MonitoringSearchService.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseParams } from '#lib/server/api/validate.js';
import { ValidationError } from '#lib/errors/index.js';
import { z } from 'zod';

const logger = createChildLogger({ module: 'MonitoringSearchUpgradeApi', logDomain: 'monitoring' });

/** A comma-separated list of ids, as in `movieIds=a,b`. */
const idList = z
	.string()
	.transform((value) =>
		value
			.split(',')
			.map((id) => id.trim())
			.filter(Boolean)
	)
	.refine((ids) => ids.length >= 1 && ids.length <= 100, 'Give 1 to 100 ids');

/**
 * What narrows a dry run. A dry run asks the indexers for every item it
 * looks at, so on a large library the whole preview can take hours and a
 * day's worth of indexer requests.
 */
const dryRunQuerySchema = z
	.object({
		maxItems: z.coerce.number().int().min(1).max(500).optional(),
		movieIds: idList.optional(),
		seriesIds: idList.optional()
	})
	.refine((query) => !(query.movieIds && query.seriesIds), {
		message: 'Give movieIds or seriesIds, not both: each one leaves the other kind out'
	});

/**
 * POST /api/monitoring/search/upgrade
 * Manually trigger upgrade search
 *
 * Query params:
 * - dryRun=true: Simulate the search without grabbing. Logs what would happen and returns detailed upgrade decisions.
 * - maxItems, movieIds, seriesIds (dry run only): preview a part of the library.
 *   maxItems bounds the movies and the episodes looked at, each; movieIds
 *   previews those movies and no episodes; seriesIds the episodes of those
 *   series and no movies. Without dryRun=true they are refused: the real
 *   search always covers the whole library.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { url } = event;
	const dryRun = url.searchParams.get('dryRun') === 'true';
	// Outside the try: a bad value is the caller's fault (400), not a failed search (500).
	const scope = parseParams(url.searchParams, dryRunQuerySchema);
	if (!dryRun && Object.values(scope).some((value) => value !== undefined)) {
		// `dryRun=True` or `dryRun=1` is not a dry run. Somebody who names a part
		// of the library wants a preview, not a real search of all of it.
		throw new ValidationError('maxItems, movieIds and seriesIds need dryRun=true');
	}

	try {
		if (dryRun) {
			// Dry-run mode: simulate the search without grabbing
			logger.info({ ...scope }, '[API] Starting upgrade search dry-run');

			const results = await monitoringSearchService.searchForUpgrades({
				...scope,
				cutoffUnmetOnly: false,
				dryRun: true
			});

			return Response.json({
				success: true,
				message: 'Upgrade search dry-run completed (no grabs performed)',
				dryRun: true,
				summary: results.summary,
				items: results.items,
				upgradeDetails: results.upgradeDetails
			});
		}

		// Normal mode: actually grab upgrades
		const result = await monitoringScheduler.runUpgradeSearch();

		return Response.json({
			success: true,
			message: 'Upgrade search completed',
			result
		});
	} catch (error) {
		logger.error('[API] Failed to run upgrade search', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: 'Failed to run upgrade search',
				message: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
