import * as m from '#lib/paraglide/messages.js';
import type { CleanupBlocker, CleanupCriteria } from '#lib/shared/cleanup.js';

export const BLOCKER_LABELS: Record<CleanupBlocker, () => string> = {
	kept: m.cleanup_blockerKept,
	favorite: m.cleanup_blockerFavorite,
	seeding: m.cleanup_blockerSeeding,
	downloading: m.cleanup_blockerDownloading,
	shared: m.cleanup_blockerShared,
	missing: m.cleanup_blockerMissing,
	read_only: m.cleanup_blockerReadOnly,
	continuing: m.cleanup_blockerContinuing
};

/** "Movies nobody has played for 30 days since they were watched" */
export function describeMatch({ scope, condition, days }: CleanupCriteria): string {
	if (scope === 'episode') return m.cleanup_matchEpisodeWatched({ days });
	if (scope === 'movie') {
		return condition === 'watched'
			? m.cleanup_matchMovieWatched({ days })
			: m.cleanup_matchMovieUnwatched({ days });
	}
	return condition === 'watched'
		? m.cleanup_matchSeriesWatched({ days })
		: m.cleanup_matchSeriesUnwatched({ days });
}
