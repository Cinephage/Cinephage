import type { StorageInsightRule, RuleContext, InsightFinding } from '../types.js';

/** Most files listed in the insight's details; the count stays exact. */
export const NAMING_MISMATCH_MAX_ITEMS = 1000;

/** One file whose path differs from what the naming settings would produce. */
export interface NamingMismatchItem {
	fileId: string;
	mediaType: 'movie' | 'episode';
	/** Movie id for movies, series id for episodes. */
	mediaId: string;
	title: string;
	currentPath: string;
	expectedPath: string;
}

/**
 * Surfaces files whose folder or file name no longer matches the configured
 * naming format - typically after the format was changed, or for files that
 * were imported by a library scan rather than renamed on import.
 *
 * Built on the rename preview (Settings → Naming → Rename), so it reports
 * exactly the files a rename would touch: "will change" and "collision"
 * items. Errors are left out (they are not a naming mismatch).
 */
export class NamingMismatchRule implements StorageInsightRule {
	readonly type = 'naming-mismatch' as const;

	async evaluate(_ctx: RuleContext): Promise<InsightFinding[]> {
		const { RenamePreviewService } =
			await import('#lib/server/library/naming/RenamePreviewService.js');
		const preview = new RenamePreviewService();
		const moviesResult = await preview.previewAllMovies();
		const episodesResult = await preview.previewAllEpisodes();

		const mismatched = [
			...moviesResult.willChange,
			...moviesResult.collisions,
			...episodesResult.willChange,
			...episodesResult.collisions
		].filter((item) => item.mediaType === 'movie' || item.mediaType === 'episode');

		// A colliding item can also be listed under willChange: count each file once.
		const byFile = new Map<string, NamingMismatchItem>();
		for (const item of mismatched) {
			if (byFile.has(item.fileId)) continue;
			byFile.set(item.fileId, {
				fileId: item.fileId,
				mediaType: item.mediaType as 'movie' | 'episode',
				mediaId: item.mediaId,
				title: item.mediaTitle,
				currentPath: item.currentFullPath,
				expectedPath: item.newFullPath
			});
		}

		const total = byFile.size;
		if (total === 0) return [];

		const movieCount = [...byFile.values()].filter((i) => i.mediaType === 'movie').length;
		const episodeCount = total - movieCount;
		const parts: string[] = [];
		if (movieCount > 0) parts.push(`${movieCount} movie file${movieCount === 1 ? '' : 's'}`);
		if (episodeCount > 0) {
			parts.push(`${episodeCount} episode file${episodeCount === 1 ? '' : 's'}`);
		}

		return [
			{
				type: this.type,
				severity: 'info',
				scope: 'global',
				title: 'Files not matching the naming format',
				summary: `${parts.join(' and ')} ${total === 1 ? 'does' : 'do'} not match the configured naming format. Review them in Settings → Naming → Rename.`,
				details: {
					items: [...byFile.values()].slice(0, NAMING_MISMATCH_MAX_ITEMS),
					truncated: total > NAMING_MISMATCH_MAX_ITEMS
				},
				itemCount: total
			}
		];
	}
}
