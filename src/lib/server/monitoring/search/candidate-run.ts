/**
 * A search run on releases that were already fetched.
 *
 * The searches for missing content and upgrades normally ask the indexers for
 * every item. Within such a run they decide on the given releases instead, and
 * only about the items these can be for. The run is found through the async
 * context, so that the searches need no second version of their own.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { parseRelease } from '#lib/server/indexers/parser/index.js';
import type { ReleaseResult } from '#lib/server/indexers/types/index.js';

/** Releases by the id of the movie or series they are for. */
export interface ReleaseCandidates {
	movies: ReadonlyMap<string, ReleaseResult[]>;
	series: ReadonlyMap<string, ReleaseResult[]>;
}

export type CandidateOwner = { movieId: string } | { seriesId: string };

interface EpisodeNumbers {
	seriesId: string;
	seasonNumber: number;
	episodeNumber: number;
}

/** What the releases of one series contain, by the numbers in their names. */
interface Coverage {
	seasons: Set<number>;
	/** `season-episode` */
	episodes: Set<string>;
	/** Episode numbers without a season, as anime releases have them. */
	absolute: Set<number>;
}

class CandidateRun {
	private readonly coverage = new Map<string, Coverage>();

	constructor(private readonly candidates: ReleaseCandidates) {}

	get movieIds(): string[] {
		return [...this.candidates.movies.keys()];
	}

	get seriesIds(): string[] {
		return [...this.candidates.series.keys()];
	}

	releasesFor(owner: CandidateOwner): ReleaseResult[] {
		const releases =
			'movieId' in owner
				? this.candidates.movies.get(owner.movieId)
				: this.candidates.series.get(owner.seriesId);
		return releases ?? [];
	}

	/**
	 * Whether a release can be for this episode. Only saves the search of the
	 * others: which releases an episode really gets is decided by the search.
	 */
	covers({ seriesId, seasonNumber, episodeNumber }: EpisodeNumbers): boolean {
		let coverage = this.coverage.get(seriesId);
		if (!coverage) {
			coverage = readCoverage(this.releasesFor({ seriesId }));
			this.coverage.set(seriesId, coverage);
		}
		return (
			coverage.seasons.has(seasonNumber) ||
			coverage.episodes.has(`${seasonNumber}-${episodeNumber}`) ||
			coverage.absolute.has(episodeNumber)
		);
	}
}

function readCoverage(releases: ReleaseResult[]): Coverage {
	const coverage: Coverage = { seasons: new Set(), episodes: new Set(), absolute: new Set() };
	for (const release of releases) {
		const { episode } = parseRelease(release.title, { sourceLanguage: release.sourceLanguage });
		// Automatic searches take no pack of several seasons or of the whole series.
		if (!episode || episode.isCompleteSeries || (episode.seasons?.length ?? 0) > 1) continue;

		const { season } = episode;
		if (season === undefined) {
			if (episode.absoluteEpisode !== undefined) coverage.absolute.add(episode.absoluteEpisode);
		} else if (episode.isSeasonPack) {
			coverage.seasons.add(season);
		} else {
			for (const number of episode.episodes ?? []) coverage.episodes.add(`${season}-${number}`);
		}
	}
	return coverage;
}

const storage = new AsyncLocalStorage<CandidateRun>();

export function withCandidateRun<T>(
	candidates: ReleaseCandidates,
	search: () => Promise<T>
): Promise<T> {
	return storage.run(new CandidateRun(candidates), search);
}

/** The run the caller is part of; undefined in a normal search. */
export function getCandidateRun(): CandidateRun | undefined {
	return storage.getStore();
}
