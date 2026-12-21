import type { MissingSubtitlesItem } from '../rules/MissingSubtitlesRule.js';
import type { InsightItemResolver } from './types.js';

export const missingSubtitlesResolver: InsightItemResolver = async ({ insight, page, limit }) => {
	const rawDetails = insight.detailsJson ? JSON.parse(insight.detailsJson) : null;
	if (!Array.isArray(rawDetails?.items)) return { items: [], total: 0 };

	const all: MissingSubtitlesItem[] = rawDetails.items;
	const sliced = all.slice((page - 1) * limit, (page - 1) * limit + limit);

	return {
		items: sliced.map((item) =>
			item.itemType === 'movie'
				? {
						id: `ms-movie-${item.id}`,
						kind: 'movie' as const,
						title: item.title,
						badges: (item.missingLanguages ?? []).map((tag) => ({
							label: tag,
							tone: 'warn' as const
						})),
						href: `/library/movie/${item.id}`
					}
				: {
						id: `ms-series-${item.id}`,
						kind: 'series' as const,
						title: item.title,
						badges: [
							{
								label: `${item.missingEpisodeCount ?? 0} episode${item.missingEpisodeCount === 1 ? '' : 's'}`,
								tone: 'warn' as const
							}
						],
						href: `/library/tv/${item.id}`
					}
		),
		total: all.length
	};
};
