import type { NamingMismatchItem } from '../rules/NamingMismatchRule.js';
import type { InsightItemResolver } from './types.js';

export const namingMismatchResolver: InsightItemResolver = async ({ insight, page, limit }) => {
	const rawDetails = insight.detailsJson ? JSON.parse(insight.detailsJson) : null;
	if (!Array.isArray(rawDetails?.items)) return { items: [], total: 0 };

	const all: NamingMismatchItem[] = rawDetails.items;
	const sliced = all.slice((page - 1) * limit, (page - 1) * limit + limit);

	return {
		items: sliced.map((item) => ({
			id: `nm-${item.fileId}`,
			kind: 'file' as const,
			title: item.title,
			subtitle: item.currentPath,
			badges: [{ label: item.mediaType, tone: 'info' as const }],
			href:
				item.mediaType === 'movie'
					? `/library/movie/${item.mediaId}`
					: `/library/tv/${item.mediaId}`,
			meta: { currentPath: item.currentPath, expectedPath: item.expectedPath }
		})),
		// Details may be capped; the list shows what is stored.
		total: all.length
	};
};
