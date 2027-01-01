/** Takes over the releases that Radarr or Sonarr have blocked. */

import {
	blocklistService,
	type BlocklistImportEntry
} from '#lib/server/blocklist/BlocklistService.js';
import { ARR_APP_NAMES, type ArrApp } from '#lib/shared/arr-import.js';
import type { ArrBlock } from './ArrClient.js';
import { toQuality } from './qualities.js';

/** The id of a title here, by the number the app gives it. */
export type LibraryIds = Map<number | undefined, string>;

export function importBlocklist(
	app: ArrApp,
	blocks: ArrBlock[],
	ids: LibraryIds
): { added: number; skipped: number } {
	const entries = blocks.flatMap((block): BlocklistImportEntry[] => {
		const id = ids.get(app === 'radarr' ? block.movieId : block.seriesId);
		const title = block.sourceTitle?.trim();
		if (!id || !title) return [];
		const date = new Date(block.date);
		const quality = block.quality?.quality && toQuality(block.quality.quality);
		return [
			{
				title,
				...(app === 'radarr' ? { movieId: id } : { seriesId: id }),
				// Theirs never end. An entry of another kind would be replaced by the next
				// failure of that release, and end with it.
				reason: 'manual',
				message: [`Imported from ${ARR_APP_NAMES[app]}`, block.indexer, block.message]
					.filter(Boolean)
					.join(' - '),
				quality: quality ?? undefined,
				protocol:
					block.protocol === 'usenet' || block.protocol === 'torrent' ? block.protocol : undefined,
				createdAt: Number.isNaN(date.getTime()) ? undefined : date.toISOString()
			}
		];
	});
	return {
		added: blocklistService.importEntries(entries),
		skipped: blocks.length - entries.length
	};
}
