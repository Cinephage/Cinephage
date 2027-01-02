/**
 * Card art for the Smart Lists hub: the first few item images of a list, as
 * URLs the browser can load (the list page's cover proxy or the TMDB image
 * proxy). Kept out of the page loads so the hub and the owner page agree.
 */
import { withBase } from '#lib/paths.js';
import { getSmartListService } from './SmartListService.js';

const CARD_ART_ITEMS = 4;

export async function smartListArt(listId: string): Promise<string[]> {
	const service = getSmartListService();
	const page = await service.getSmartListItems(listId, {
		page: 1,
		limit: CARD_ART_ITEMS,
		activeOnly: true
	});
	const urls: string[] = [];
	for (const item of page.items) {
		if (item.coverUrl) urls.push(withBase(item.coverUrl));
		else if (item.posterPath) urls.push(withBase(`/api/images/tmdb/w185${item.posterPath}`));
		if (urls.length >= CARD_ART_ITEMS) break;
	}
	return urls;
}

/** Every list with its `art` array attached, in the given order. */
export async function withSmartListArt<T extends { id: string }>(
	lists: T[]
): Promise<(T & { art: string[] })[]> {
	return Promise.all(lists.map(async (list) => ({ ...list, art: await smartListArt(list.id) })));
}
