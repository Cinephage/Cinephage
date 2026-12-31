import { and, eq, exists, inArray, or } from 'drizzle-orm';
import { episodes, movies, rootFolders, series } from '#lib/server/db/schema.js';
import type { StorageInsightRule, RuleContext, InsightFinding } from '../types.js';
import { pathExists } from '../path-exists.js';
import { createEventLoopPacer } from '#lib/server/utils/event-loop.js';

/** One movie or series that lacks subtitles its language profile requires. */
export interface MissingSubtitlesItem {
	itemType: 'movie' | 'series';
	id: string;
	title: string;
	/** Movies: the missing language tags (e.g. "en", "fr"). */
	missingLanguages?: string[];
	/** Series: how many episodes with a file miss at least one subtitle. */
	missingEpisodeCount?: number;
}

/**
 * Surfaces media with a file that lacks subtitles its language profile
 * requires - the same check the Missing Subtitles task runs before searching,
 * so this shows what that task still has to fill (or keeps failing to).
 *
 * Only items that want subtitles count (per-episode overrides respected), and
 * only items with a file: an episode without a file is missing content, not
 * subtitles. Monitoring is ignored on purpose: an unmonitored movie missing
 * subtitles is still worth seeing, even if no automatic search will run.
 *
 * Media under an unreachable root folder is skipped. The status check stats
 * every subtitle file, so an unmounted drive would otherwise report the whole
 * library as missing subtitles; health-issues already reports that folder.
 */
export class MissingSubtitlesRule implements StorageInsightRule {
	readonly type = 'missing-subtitles' as const;

	async evaluate(ctx: RuleContext): Promise<InsightFinding[]> {
		const { LanguageProfileService } =
			await import('#lib/server/subtitles/services/LanguageProfileService.js');
		const profiles = LanguageProfileService.getInstance();

		const unreachableRoots = new Set<string>();
		for (const folder of ctx.db
			.select({ id: rootFolders.id, path: rootFolders.path })
			.from(rootFolders)
			.all()) {
			if (!(await pathExists(folder.path))) unreachableRoots.add(folder.id);
		}
		const isReachable = (rootFolderId: string | null): boolean =>
			!rootFolderId || !unreachableRoots.has(rootFolderId);

		const items: MissingSubtitlesItem[] = [];
		let missingMovies = 0;
		let missingEpisodes = 0;
		// The status queries resolve without leaving the current turn of the event
		// loop, so awaiting them lets nothing else run.
		const pacer = createEventLoopPacer();

		const movieRows = ctx.db
			.select({ id: movies.id, title: movies.title, rootFolderId: movies.rootFolderId })
			.from(movies)
			.where(and(eq(movies.hasFile, true), eq(movies.wantsSubtitles, true)))
			.all();

		for (const movie of movieRows) {
			if (!isReachable(movie.rootFolderId)) continue;
			await pacer.yieldIfDue();
			const status = await profiles.getMovieSubtitleStatus(movie.id);
			if (status.satisfied || status.missing.length === 0) continue;
			missingMovies++;
			items.push({
				itemType: 'movie',
				id: movie.id,
				title: movie.title,
				missingLanguages: [...new Set(status.missing.map((requirement) => requirement.tag))]
			});
		}

		const seriesRows = ctx.db
			.select({
				id: series.id,
				title: series.title,
				wantsSubtitles: series.wantsSubtitles,
				rootFolderId: series.rootFolderId
			})
			.from(series)
			.where(
				or(
					eq(series.wantsSubtitles, true),
					exists(
						ctx.db
							.select({ id: episodes.id })
							.from(episodes)
							.where(
								and(eq(episodes.seriesId, series.id), eq(episodes.wantsSubtitlesOverride, true))
							)
					)
				)
			)
			.all();

		for (const show of seriesRows) {
			if (!isReachable(show.rootFolderId)) continue;
			await pacer.yieldIfDue();
			const missingIds = await profiles.getSeriesEpisodesMissingSubtitles(show.id);
			if (missingIds.length === 0) continue;

			// Per-episode opt-out wins over the series setting.
			const overrides = ctx.db
				.select({ id: episodes.id, override: episodes.wantsSubtitlesOverride })
				.from(episodes)
				.where(inArray(episodes.id, missingIds))
				.all();
			const wanted = overrides.filter(
				(episode) => (episode.override ?? show.wantsSubtitles ?? true) !== false
			).length;
			if (wanted === 0) continue;

			missingEpisodes += wanted;
			items.push({
				itemType: 'series',
				id: show.id,
				title: show.title,
				missingEpisodeCount: wanted
			});
		}

		if (items.length === 0) return [];

		const parts: string[] = [];
		if (missingMovies > 0) parts.push(`${missingMovies} movie${missingMovies === 1 ? '' : 's'}`);
		if (missingEpisodes > 0) {
			parts.push(`${missingEpisodes} episode${missingEpisodes === 1 ? '' : 's'}`);
		}
		const total = missingMovies + missingEpisodes;

		return [
			{
				type: this.type,
				severity: 'info',
				scope: 'global',
				title: 'Missing subtitles',
				summary: `${parts.join(' and ')} ${total === 1 ? 'lacks' : 'lack'} subtitles required by ${total === 1 ? 'its' : 'their'} language profile.`,
				details: { items },
				itemCount: total
			}
		];
	}
}
