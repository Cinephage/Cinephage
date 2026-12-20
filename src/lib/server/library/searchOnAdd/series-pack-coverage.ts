/**
 * Which missing episodes a release found by a series-wide search really holds.
 *
 * A series-level query returns everything the indexers know about the show:
 * complete-series packs, but also single-season packs and lone episodes. The
 * grab must only claim the episodes the release contains. Claiming every
 * missing episode for an S01 pack marks the other seasons as downloading,
 * which hides them from the missing list and stops them from being searched.
 */

/** Both the parser's EpisodeInfo and getEpisodeInfo()'s normalized one fit. */
export interface ReleaseEpisodeScope {
	season?: number;
	seasons?: number[];
	episodes?: number[];
	isSeasonPack: boolean;
	isCompleteSeries: boolean;
	isDaily?: boolean;
}

export interface CoverageEpisode {
	id: string;
	seasonNumber: number;
	episodeNumber: number;
}

export function selectCoveredEpisodeIds(
	episodeInfo: ReleaseEpisodeScope | undefined,
	missingEpisodes: readonly CoverageEpisode[]
): string[] {
	if (!episodeInfo || episodeInfo.isDaily) return [];

	if (episodeInfo.isCompleteSeries) {
		return missingEpisodes.map((episode) => episode.id);
	}

	if (episodeInfo.seasons && episodeInfo.seasons.length > 0) {
		const seasons = new Set(episodeInfo.seasons);
		// A multi-season entry is normally a pack covering every episode in
		// those seasons. If a specific episode list is also present and this
		// isn't flagged as a pack, it's a multi-episode release spanning more
		// than one season - claim only those episodes, not the whole seasons.
		if (!episodeInfo.isSeasonPack && episodeInfo.episodes && episodeInfo.episodes.length > 0) {
			const episodeNumbers = new Set(episodeInfo.episodes);
			return missingEpisodes
				.filter(
					(episode) =>
						seasons.has(episode.seasonNumber) && episodeNumbers.has(episode.episodeNumber)
				)
				.map((episode) => episode.id);
		}
		return missingEpisodes
			.filter((episode) => seasons.has(episode.seasonNumber))
			.map((episode) => episode.id);
	}

	if (episodeInfo.season === undefined) return [];
	const season = episodeInfo.season;

	if (episodeInfo.isSeasonPack) {
		return missingEpisodes
			.filter((episode) => episode.seasonNumber === season)
			.map((episode) => episode.id);
	}

	if (!episodeInfo.episodes || episodeInfo.episodes.length === 0) return [];
	const episodeNumbers = new Set(episodeInfo.episodes);
	return missingEpisodes
		.filter(
			(episode) => episode.seasonNumber === season && episodeNumbers.has(episode.episodeNumber)
		)
		.map((episode) => episode.id);
}
