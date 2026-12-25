/** Resolve now/next guide entries for lineup items, honouring EPG source overrides. */

import { getEpgService } from './EpgService.js';
import { buildResolvedEpgChannelPlan } from './epg-utils.js';
import type { ChannelNowNext } from '#lib/types/livetv.js';

export interface LineupNowNextTarget {
	id: string;
	channelId: string;
	epgSourceChannelId: string | null;
}

/** Map keyed by lineup item id. */
export function resolveLineupNowNext(lineup: LineupNowNextTarget[]): Map<string, ChannelNowNext> {
	const byLineupId = new Map<string, ChannelNowNext>();
	if (lineup.length === 0) return byLineupId;

	const plan = buildResolvedEpgChannelPlan(
		lineup.map((item) => item.channelId),
		lineup.map((item) => ({
			channelId: item.channelId,
			epgSourceChannelId: item.epgSourceChannelId
		}))
	);
	const nowNext = getEpgService().getNowAndNext(plan.sourceChannelIds);

	for (const item of lineup) {
		const sourceChannelId = item.epgSourceChannelId ?? item.channelId;
		const entry = nowNext.get(sourceChannelId);
		byLineupId.set(item.id, {
			channelId: item.channelId,
			now: entry?.now ?? null,
			next: entry?.next ?? null
		});
	}

	return byLineupId;
}
