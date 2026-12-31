/**
 * Unified Indexer Types
 *
 * This module provides the canonical type definitions for the indexer system.
 * All indexer-related code should import types from this module.
 *
 * Structure:
 * - protocol.ts: Protocol types (torrent, usenet, streaming) and settings
 * - auth.ts: Authentication methods and configurations
 * - accessType.ts: Access/privacy levels (public, semi-private, private)
 * - category.ts: Newznab-compatible categories
 * - definition.ts: Indexer definition structure (blueprints)
 * - config.ts: Indexer configuration (user instances)
 * - release.ts: Search result types
 * - search.ts: Search criteria types
 * - interfaces.ts: Core interfaces for indexer implementations
 */

// =============================================================================
// PROTOCOL TYPES
// =============================================================================
export {
	// Types
	type IndexerProtocol,
	type TorrentProtocolSettings,
	type UsenetProtocolSettings,
	type StreamingProtocolSettings,
	type ProtocolSettings,
	type TorrentResultFields,
	type UsenetResultFields,
	type StreamingResultFields
} from './protocol';

// =============================================================================
// AUTHENTICATION TYPES
// =============================================================================
export {
	// Types
	type AuthMethod,
	type AuthResult,
	// Definition-level auth configs
	type DefinitionAuthConfigBase,
	type DefinitionCookieAuthConfig,
	type DefinitionApiKeyAuthConfig,
	type DefinitionPasskeyAuthConfig,
	type DefinitionFormAuthConfig,
	type DefinitionAuthConfig,
	requiresCredentials
} from './auth';

// =============================================================================
// ACCESS TYPE
// =============================================================================
export {
	// Types
	type IndexerAccessType,
	// Functions
	requiresAuthentication
} from './accessType';

// =============================================================================
// CATEGORY TYPES
// =============================================================================
export {
	// Types
	Category,
	type ContentType,
	type CategoryMapping,
	type SearchTypeCategory,
	// Constants
	MOVIE_CATEGORIES,
	TV_CATEGORIES,
	AUDIO_CATEGORIES,
	BOOK_CATEGORIES,
	XXX_CATEGORIES,
	// Functions
	isMovieCategory,
	isTvCategory,
	isAudioCategory,
	isBookCategory,
	isPcCategory,
	isConsoleCategory,
	isXxxCategory,
	getCategoryContentType,
	expandCategoriesForClassification,
	// Legacy compatibility functions
	getCategoriesForSearchType,
	categoryMatchesSearchType,
	indexerHasCategoriesForSearchType,
	restrictionAllowsSearchType
} from './category';

// =============================================================================
// DEFINITION TYPES
// =============================================================================
export {
	// Types
	type SettingFieldType,
	type SettingField,
	type SearchParam,
	type SearchMode,
	type IndexerCapabilities,
	type EpisodeFormatType,
	type MovieFormatType,
	type SearchFormats,
	type DefinitionSource,
	type BaseIndexerDefinition,
	type NativeIndexerDefinition,
	type YamlIndexerDefinition,
	type IndexerDefinition,
	type YamlLoginConfig,
	type YamlSearchConfig,
	type YamlSearchPath,
	type YamlFieldSelector,
	// Capability utilities
	getSearchMode,
	supportsParam,
	canHandleSearchType
} from './definition';

// =============================================================================
// CONFIG TYPES
// =============================================================================
export {
	// Types
	type IndexerConfig,
	type HealthStatus,
	type IndexerStatus,
	type IndexerWithStatus,
	type IndexerFilters,
	type IndexerSort
} from './config';

// =============================================================================
// RELEASE TYPES
// =============================================================================
export {
	// Types
	type ReleaseResult,
	type ParsedRelease,
	type QualityScore,
	type EnhancedReleaseResult,
	type EpisodeInfo,
	type IndexerSearchResult,
	type RejectedIndexer,
	type SearchResult,
	type EnhancedSearchResult,
	type ReleaseInfo,
	formatSize,
	parseSize,
	// Episode info helpers
	getEpisodeInfo,
	isSeasonPack
} from './release';

// =============================================================================
// SEARCH TYPES
// =============================================================================
export {
	// Types
	type SearchType,
	type BaseSearchCriteria,
	type MovieSearchCriteria,
	type TvSearchCriteria,
	type MusicSearchCriteria,
	type BookSearchCriteria,
	type BasicSearchCriteria,
	type SearchCriteria,
	// Functions
	isMovieSearch,
	isTvSearch,
	isMusicSearch,
	isBookSearch,
	isNewestReleasesRequest,
	hasSearchableIds,
	createTextOnlyCriteria,
	createIdOnlyCriteria,
	criteriaToString,
	// Episode token helpers (legacy - prefer SearchFormatProvider for new code)
	generateEpisodeTokenFormats,
	/**
	 * @deprecated Use SearchFormatProvider and preferredEpisodeFormat instead.
	 * Episode token composition is now handled by TemplateEngine.
	 */
	queryContainsEpisodeToken,
	/**
	 * @deprecated Use SearchFormatProvider and preferredEpisodeFormat instead.
	 * Episode token composition is now handled by TemplateEngine.
	 */
	keywordsContainEpisodeToken
} from './search';

// =============================================================================
// INTERFACE TYPES
// =============================================================================
export {
	// Types
	type IIndexer,
	type DownloadTorrentOptions,
	type IndexerDownloadResult,
	type IIndexerFactory
} from './interfaces';

// =============================================================================
// CONSTANTS
// =============================================================================

/** Definition ID for the internal Cinephage Stream indexer */
export const CINEPHAGE_STREAM_DEFINITION_ID = 'cinephage-stream';
