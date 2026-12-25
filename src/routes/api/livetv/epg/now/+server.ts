/**
 * EPG Now/Next API
 *
 * GET /api/livetv/epg/now - Get current and next program for all lineup channels
 *
 * Supports EPG source overrides - when a channel has epgSourceChannelId set,
 * EPG data is fetched from that channel instead of the primary channel.
 */

import type { RequestHandler } from './$types';
import { resolveLineupNowNext } from '#lib/server/livetv/epg/lineup-now-next.js';
import { channelLineupService } from '#lib/server/livetv/lineup/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { EpgProgram, EpgProgramWithProgress } from '#lib/types/livetv.js';

const logger = createChildLogger({ module: 'LiveTvEpgNow', logDomain: 'livetv' });

interface NowNextEntry {
	now: EpgProgramWithProgress | null;
	next: EpgProgram | null;
}

/** Now-playing programmes across Live TV channels */
export const GET: RequestHandler = async () => {
	try {
		// Get full lineup to access EPG source overrides
		const lineup = await channelLineupService.getLineup();

		if (lineup.length === 0) {
			return Response.json({
				success: true,
				channels: {}
			});
		}

		// Now/next is keyed by lineup item; the admin UI keys on the cached
		// channel id, so map it back here.
		const nowNext = resolveLineupNowNext(lineup);
		const channels: Record<string, NowNextEntry> = {};
		for (const item of lineup) {
			const entry = nowNext.get(item.id);
			channels[item.channelId] = {
				now: entry?.now ?? null,
				next: entry?.next ?? null
			};
		}

		return Response.json({
			success: true,
			channels
		});
	} catch (error) {
		logger.error('[API] Failed to get EPG now/next', error instanceof Error ? error : undefined);
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Failed to get EPG data'
			},
			{ status: 500 }
		);
	}
};
