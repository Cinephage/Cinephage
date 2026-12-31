/**
 * Refresh Series API
 *
 * POST /api/library/series/[id]/refresh
 * Refreshes series metadata and populates all seasons/episodes from TMDB
 *
 * Returns a Server-Sent Events stream with progress updates to keep the
 * connection alive for long-running operations (prevents 502 through reverse proxies)
 */

import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { createSSEOperationStream } from '#lib/server/sse.js';
import { db } from '#lib/server/db/index.js';
import { series } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { refreshSeries } from '#lib/server/library/series-refresh.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	startRefresh,
	stopRefresh,
	isSeriesRefreshing
} from '#lib/server/library/ActiveSearchTracker.js';

const logger = createChildLogger({ module: 'LibrarySeriesRefreshApi', logDomain: 'scans' });

interface ProgressEvent {
	type: 'progress';
	seasonNumber: number;
	totalSeasons: number;
	message: string;
}

interface CompleteEvent {
	type: 'complete';
	success: true;
	episodeCount: number;
	episodeFileCount: number;
	/** Non-fatal conditions the user should know about (surfaces in the UI). */
	warning?: string;
}

interface ErrorEvent {
	type: 'error';
	message: string;
}

type SSEEvent = ProgressEvent | CompleteEvent | ErrorEvent;

export const POST: RequestHandler = async ({ params, request }) => {
	const { id } = params;

	// Get the series
	const [seriesData] = await db.select().from(series).where(eq(series.id, id));

	if (!seriesData) {
		error(404, 'Series not found');
	}

	// Check if a refresh is already running for this series
	if (isSeriesRefreshing(id)) {
		error(409, 'A refresh is already in progress for this series');
	}

	// Track this refresh
	const refreshId = `series-refresh-${id}`;
	startRefresh(refreshId, { seriesId: id });

	return createSSEOperationStream(
		request,
		async ({ send, signal, isAborted }) => {
			const sendEvent = (event: SSEEvent) => {
				if (isAborted()) return;
				send(event.type, event);
			};

			try {
				const result = await refreshSeries(seriesData, { isAborted: () => signal.aborted });
				if (!result) return;

				// Send completion event
				sendEvent({ type: 'complete', success: true, ...result });
			} catch (err) {
				logger.error(
					'[RefreshSeries] Failed to refresh series',
					err instanceof Error ? err : undefined
				);
				sendEvent({
					type: 'error',
					message: err instanceof Error ? err.message : 'Failed to refresh series from TMDB'
				});
			} finally {
				stopRefresh(refreshId);
			}
		},
		{ heartbeatInterval: 25000 }
	);
};
