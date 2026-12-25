/**
 * GET /api/library/series/[id]/episode-groups
 * Returns the orderings a series can use - TMDB episode groups, plus every
 * external numbering (TVmaze, TVDB, IMDb via OMDb) with whether it can serve
 * this series - and the current one.
 */

import type { RequestHandler } from './$types.js';
import { db } from '#lib/server/db/index.js';
import { series } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import {
	fetchEpisodeGroups,
	buildEpisodeGroupInfoList
} from '#lib/server/metadata/EpisodeGroupService.js';
import { listExternalOrderings } from '#lib/server/metadata/ordering/external-ordering.js';
import { orderingFromColumns, orderingToColumns } from '#lib/server/metadata/ordering/types.js';

const logger = createChildLogger({ module: 'LibrarySeriesEpisodeGroupsApi', logDomain: 'scans' });

export const GET: RequestHandler = async ({ params }) => {
	try {
		const [seriesItem] = await db
			.select({
				tmdbId: series.tmdbId,
				tvdbId: series.tvdbId,
				imdbId: series.imdbId,
				tvmazeId: series.tvmazeId,
				episodeOrdering: series.episodeOrdering,
				episodeGroupId: series.episodeGroupId
			})
			.from(series)
			.where(eq(series.id, params.id));

		if (!seriesItem) {
			return Response.json({ success: false, error: 'Series not found' }, { status: 404 });
		}

		const selected = orderingToColumns(
			orderingFromColumns(seriesItem.episodeOrdering, seriesItem.episodeGroupId)
		);
		const [groupsResponse, external] = await Promise.all([
			fetchEpisodeGroups(seriesItem.tmdbId),
			listExternalOrderings({
				tvdbId: seriesItem.tvdbId,
				imdbId: seriesItem.imdbId,
				tvmazeId: seriesItem.tvmazeId
			})
		]);
		if (external.tvmazeId && external.tvmazeId !== seriesItem.tvmazeId) {
			// Keep the lookup: the next plan build or refresh needs no second one.
			await db.update(series).set({ tvmazeId: external.tvmazeId }).where(eq(series.id, params.id));
		}

		return Response.json({
			success: true,
			episodeGroups: buildEpisodeGroupInfoList(groupsResponse, selected.episodeGroupId),
			externalOrderings: external.options,
			selectedOrdering: selected.episodeOrdering,
			selectedGroupId: selected.episodeGroupId
		});
	} catch (error) {
		logger.error(
			'[EpisodeGroups] Failed to fetch episode groups',
			error instanceof Error ? error : undefined
		);
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to fetch episode groups'
			},
			{ status: 500 }
		);
	}
};
