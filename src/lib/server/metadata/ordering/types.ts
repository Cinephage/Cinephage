/**
 * Episode ordering: which numbering a series' seasons and episodes follow.
 *
 * TMDB is always the identity and metadata source. An ordering only decides
 * how TMDB's episodes are numbered:
 *  - 'tmdb':       TMDB's own seasons.
 *  - 'tmdb_group': a TMDB episode group (community re-cut of the episodes).
 *  - 'tvmaze', 'tvdb', 'imdb': an external numbering laid over TMDB's
 *    episodes (see external-ordering.ts). 'imdb' is read through OMDb.
 *
 * Stored as two columns: series.episode_ordering (the source) and
 * series.episode_group_id (only for 'tmdb_group').
 */

export type ExternalOrderingSource = 'tvmaze' | 'tvdb' | 'imdb';
export type EpisodeOrderingSource = 'tmdb' | 'tmdb_group' | ExternalOrderingSource;

export const EXTERNAL_ORDERING_SOURCES: readonly ExternalOrderingSource[] = [
	'tvmaze',
	'tvdb',
	'imdb'
] as const;

export const EPISODE_ORDERING_SOURCES: readonly EpisodeOrderingSource[] = [
	'tmdb',
	'tmdb_group',
	...EXTERNAL_ORDERING_SOURCES
] as const;

export type EpisodeOrdering =
	| { source: 'tmdb' }
	| { source: 'tmdb_group'; groupId: string }
	| { source: ExternalOrderingSource };

/**
 * Library-level default ordering for newly added series. 'tmdb' keeps the
 * behaviour from before this setting existed: TMDB order, or an
 * auto-selected TMDB episode group.
 */
export type DefaultEpisodeOrdering = 'tmdb' | ExternalOrderingSource;

export const DEFAULT_EPISODE_ORDERINGS: readonly DefaultEpisodeOrdering[] = [
	'tmdb',
	...EXTERNAL_ORDERING_SOURCES
] as const;

/** Ids an external source needs to find a series. */
export interface SeriesExternalIds {
	tvdbId?: number | null;
	imdbId?: string | null;
	tvmazeId?: number | null;
}

export const TMDB_ORDERING: EpisodeOrdering = { source: 'tmdb' };

export function isExternalOrderingSource(value: unknown): value is ExternalOrderingSource {
	return EXTERNAL_ORDERING_SOURCES.includes(value as ExternalOrderingSource);
}

/**
 * Read the stored columns. Anything unrecognised reads as TMDB order, and a
 * 'tmdb_group' without a group id cannot be honoured, so it reads as TMDB too.
 */
export function orderingFromColumns(
	source: string | null | undefined,
	groupId: string | null | undefined
): EpisodeOrdering {
	if (source === 'tmdb_group') {
		return groupId ? { source: 'tmdb_group', groupId } : TMDB_ORDERING;
	}
	if (isExternalOrderingSource(source)) return { source };
	return TMDB_ORDERING;
}

export function orderingToColumns(ordering: EpisodeOrdering): {
	episodeOrdering: EpisodeOrderingSource;
	episodeGroupId: string | null;
} {
	return {
		episodeOrdering: ordering.source,
		episodeGroupId: ordering.source === 'tmdb_group' ? ordering.groupId : null
	};
}

export function sameOrdering(a: EpisodeOrdering, b: EpisodeOrdering): boolean {
	if (a.source !== b.source) return false;
	if (a.source === 'tmdb_group' && b.source === 'tmdb_group') return a.groupId === b.groupId;
	return true;
}

/** Short description for logs. */
export function describeOrdering(ordering: EpisodeOrdering): string {
	return ordering.source === 'tmdb_group' ? `tmdb_group:${ordering.groupId}` : ordering.source;
}
