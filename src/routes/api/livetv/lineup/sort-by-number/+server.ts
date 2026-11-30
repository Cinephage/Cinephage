/**
 * Sort the Live TV lineup by channel number.
 *
 * POST /api/livetv/lineup/sort-by-number
 *
 * The lineup page re-sorts on an explicit number edit; this rewrites the whole
 * lineup in one call, which is what a freshly imported (provider-numbered)
 * lineup needs. Drag-and-drop stays the manual override.
 */

import type { RequestHandler } from './$types';
import { channelLineupService } from '#lib/server/livetv/lineup/index.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'LiveTvLineupSortByNumber', logDomain: 'livetv' });

export const POST: RequestHandler = async () => {
	try {
		const result = await channelLineupService.sortByChannelNumber();
		return Response.json({ success: true, ...result });
	} catch (error) {
		logger.error(
			'[API] Failed to sort lineup by channel number',
			error instanceof Error ? error : undefined
		);
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to sort lineup'
			},
			{ status: 500 }
		);
	}
};
