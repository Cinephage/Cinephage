import * as m from '#lib/paraglide/messages.js';
import type { UnreachableFolder } from '#lib/types/downloadClient.js';

const SAVED_IN = {
	movie: m.downloadClients_unreachable_movies,
	tv: m.downloadClients_unreachable_tv,
	music: m.downloadClients_unreachable_music
};

/** What to tell the user about folders a connection test found out of reach, one line per fact. */
export function describeUnreachableFolders(folders: UnreachableFolder[] | undefined): string[] {
	if (!folders?.length) return [];
	return [
		...folders.flatMap(({ media, path, ignoredCategory }) => [
			SAVED_IN[media]({ path }),
			...(ignoredCategory
				? [
						m.downloadClients_unreachable_ignoredCategory({
							category: ignoredCategory.name,
							path: ignoredCategory.path
						})
					]
				: [])
		]),
		m.downloadClients_unreachable_hint()
	];
}
