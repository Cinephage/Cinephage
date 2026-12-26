/**
 * Which releases a search limited to some episodes of a series may take: a
 * pack only when everything it holds is among them.
 */

import { todayDateString } from '#lib/utils/format.js';
import { getEpisodeInfo, type EnhancedReleaseResult } from '#lib/server/indexers/types/release.js';
import { selectCoveredEpisodeIds, type CoverageEpisode } from './series-pack-coverage.js';

export type ReleaseFilter = (release: EnhancedReleaseResult) => boolean;

export function releaseFilterForScope(
	seriesEpisodes: (CoverageEpisode & { airDate: string | null })[],
	episodeIds: ReadonlySet<string>
): ReleaseFilter {
	const today = todayDateString();
	// A pack cannot hold what has not aired, and specials do not come with
	// season packs.
	const packable = seriesEpisodes.filter(
		(e) => e.seasonNumber !== 0 && !!e.airDate && e.airDate <= today
	);

	return (release) => {
		const info = getEpisodeInfo(release);
		if (!info) return false;
		const isPack = info.isSeasonPack || info.isCompleteSeries || (info.seasons?.length ?? 0) > 1;
		// A release of single episodes that cannot be placed by number (daily,
		// absolute) was matched by the episode search itself.
		// The parser calls a range from season 1 a complete series. Where the
		// seasons can be read, they say what the pack holds.
		const readable = isPack && hasReadableSeasons(info.seasons);
		// Two numbers that are not such a list may be the ends of a longer range.
		if (isPack && info.seasons?.length === 2 && !readable) return false;
		const covered = selectCoveredEpisodeIds(
			readable ? { ...info, isCompleteSeries: false } : info,
			isPack ? packable : seriesEpisodes
		);
		if (isPack && covered.length === 0) return false;
		// Also a listed season the library has no aired episode of yet.
		const listed = isPack ? (info.seasons ?? []) : [];
		if (listed.some((n) => n !== 0 && !packable.some((e) => e.seasonNumber === n))) return false;
		return covered.every((id) => episodeIds.has(id));
	};
}

/** The parser keeps only the two ends of a range it does not expand. */
function hasReadableSeasons(seasons: number[] | undefined): boolean {
	if (!seasons || seasons.length === 0) return false;
	if (seasons.length !== 2) return true;
	const [first, last] = seasons;
	return last > first && last - first < 20;
}
