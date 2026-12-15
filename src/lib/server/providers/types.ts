/**
 * Shared shapes for the external TV data clients in this folder (TVDB,
 * TVmaze, OMDb). These are plain API clients; what Cinephage does with their
 * data lives with the feature (e.g. metadata/ordering for episode numbering).
 */

/** One regular (non-special) episode, numbered the way the provider numbers it. */
export interface ProviderEpisode {
	seasonNumber: number;
	episodeNumber: number;
	/** YYYY-MM-DD, or null when the provider has no date. */
	airDate: string | null;
}
