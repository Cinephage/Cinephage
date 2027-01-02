/**
 * Embedded Schema Synchronization
 *
 * This module handles database schema management without external migration files.
 * Similar to Radarr/Sonarr's approach - all schema definitions are embedded in code.
 *
 * On startup:
 * 1. Ensures all tables exist (CREATE TABLE IF NOT EXISTS)
 * 2. Checks schema version and applies incremental updates if needed
 * 3. Creates indexes for performance
 */

import Database from 'better-sqlite3';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ logDomain: 'system' as const });
// Import extracted migrations and helpers
import { MIGRATIONS } from './migrations/index.js';
import {
	createBetterAuthIndexes,
	hasLegacyLiveTvSchema,
	cleanupLiveTvTables,
	setSchemaVersion,
	getAppliedMigrations,
	backfillMigrationRecords,
	detectAndFixSchemaDrift,
	verifySchemaIntegrity,
	applyMigration,
	BETTER_AUTH_TABLE_DEFINITIONS
} from './migration-helpers.js';
/**
 * Current schema version - increment when adding schema changes
 * Version 1: Initial complete schema
 * Version 2: Added profile_size_limits, custom_formats, naming_presets tables
 * Version 3: Added read_only column to root_folders for virtual mount support (NZBDav)
 * Version 4: Fix invalid scoring profile references and ensure default profile exists
 * Version 5: Added preserve_symlinks column to root_folders for NZBDav/rclone symlink preservation
 * Version 6: Added nntp_servers and nzb_stream_mounts tables for NZB streaming
 * Version 7: Added streamability, extraction columns to nzb_stream_mounts for compressed archive support
 * Version 8: Fixed nzb_stream_mounts status CHECK constraint to include all extraction states
 * Version 9: Remove deprecated qualityPresets system in favor of scoringProfiles
 * Version 10: Flag series with broken episode metadata for automatic repair
 * Version 11: Added temp path columns to download_clients for SABnzbd dual folder support
 * Version 12: Added media_browser_servers table for Jellyfin/Emby integration
 * Version 13: Removed Live TV feature
 * Version 14: Added new Live TV feature (external API-based)
 * Version 15: Removed Live TV EPG cache (unused - API does not provide EPG)
 * Version 16: Added Live TV stream health tracking table
 * Version 17: Added Live TV EPG with XMLTV support (sources, channel mapping, programs)
 * Version 18: Added EPG performance optimization indexes
 * Version 19: Added EPG search optimization indexes (composite source+name, xmltv lookups)
 * Version 20: Added DaddyHD provider support (provider column on channels cache)
 * Version 21: Added cached_server column to livetv_channels_cache for DaddyHD server caching
 * Version 22: Removed all Live TV tables (feature rewrite)
 * Version 23: Added stalker_accounts table for Live TV Stalker Portal support
 * Version 24: Added stalker_categories and stalker_channels tables for channel caching
 * Version 25: Added channel_categories and channel_lineup_items tables for user lineup management
 * Version 26: Added epg_programs table for storing EPG data from Stalker portals
 * Version 27: Added channel_lineup_backups table for backup channel sources
 * Version 28: Dropped old live_tv_settings table (replaced by EPG scheduler settings)
 * Version 29: Clean break migration - drops all orphaned Live TV tables from intermediate rewrites
 * Version 30: Add device parameters to stalker_accounts for proper Stalker protocol support
 * Version 31: Add portal scanner tables (stalker_portals, portal_scan_results, portal_scan_history)
 * Version 32: Add EPG tracking columns to stalker_accounts for visibility and sync status
 * Version 33: Add EPG source override column to channel_lineup_items
 * Version 34: Add url_base column to download_clients
 * Version 35: Add mount_mode column to download_clients
 * Version 36: Add nzb_segment_cache table for persistent prefetched segments
 * Version 37: Add stream_url_type column to stalker_accounts for tracking URL resolution method
 * Version 38: Add alternate_titles table for multi-title search support
 * Version 39: Add release_group column to download_queue and download_history
 * Version 40: Add captcha_solver_settings table for anti-bot configuration
 * Version 41: Add default_monitored to root_folders for unmonitor-by-default on scan (Issue #81)
 * Version 42: Add activities table for unified activity tracking
 * Version 43: Add activity_details table for granular activity logging
 * Version 44: Add list_metadata table for external list synchronization tracking
 * Version 45: Add smart_lists table for dynamic content lists
 * Version 46: Add activities and activity_details tables for unified activity tracking
 * Version 47: Add task_settings table for per-task configuration with migration from monitoring_settings
 * Version 48: Dedupe episode_files and enforce unique series/path constraint
 * Version 49: Backfill orphaned download_history imported/streaming rows to removed status
 * Version 50: Fresh start for Live TV with multi-provider support (Stalker, XStream, M3U)
 * Version 51: Fix channel lineup foreign key references
 * Version 52: Fix epg_programs table schema for multi-provider support
 * Version 53: Add iptv_org_config column to livetv_accounts for IPTV-Org provider support
 * Version 54: Add cookies and cookies_expiration_date columns to indexer_status for persistent session storage
 * Version 55: Add health tracking columns to download_clients
 * Version 56: Reserved - retired during Better Auth schema refactor
 * Version 57: Reserved - retired during Better Auth schema refactor
 * Version 58: Reserved - retired during Better Auth schema refactor
 * Version 59: Reserved - retired during Better Auth schema refactor
 * Version 60: Add user_api_key_secrets table for encrypted API key storage
 * Version 61: Rename Live TV API Key to Media Streaming API Key
 * Version 62: Add role column to user table for RBAC
 * Version 63: Repair Better Auth schema drift and add missing plugin tables
 * Version 64: Promote the sole bootstrap user to admin if older auth code created it as user
 * Version 65: Migrate Better Auth apikey schema from userId -> referenceId and add configId
 * Version 66: Fix apikey schema migration for databases stuck after v65
 * Version 67: Add Better Auth rateLimit.id column required by adapter-generated IDs
 * Version 68: Add edition column to episode_files for rename preservation
 * Version 69: Add indexes on download_history for activity query performance
 * Version 70: Drop unused activities scaffolding tables (activities, activity_details)
 * Version 71: Add download_queue_tombstones table for local-removal suppression window
 * Version 72: Add adaptive subtitle searching columns for movies and episodes
 * Version 73: Allow Plex in media_browser_servers server_type constraint
 * Version 74: Consolidate legacy nzb-mount clients into sabnzbd mount mode
 * Version 75: Add language column to user table for UI localization preference
 * Version 76: Add media_sub_type to root_folders for anime library routing
 * Version 77: Add first-class libraries table with media library linkage
 * Version 78: Backfill existing movies and series to seeded system libraries
 * Version 79: Migrate custom format audio conditions to canonical audio schema
 * Version 80: Built-in profile score overrides table
 * Version 81: Unify scoring profile architecture - add isBuiltIn, min/max resolution, source columns
 * Version 82: Add media server sync tables
 * Version 83: Add movie collection columns
 * Version 84: Add release_date to movies and first_air_date to series
 * Version 85: Add metadata provider columns for library/series provider override and refs
 * Version 86: Add metadata provider columns for movies
 * Version 87: Add blocked_media table for media blocklist
 * Version 88: Add root folder scan filters
 * Version 89: Add blocked keywords table
 * Version 90: Add durable library job tables
 * Version 101: Add Cinephage API subsystem tables (cinephage_api_config, cinephage_api_modules)
 * Version 102: Add indexers.is_built_in column for system-owned indexer rows
 * Version 103: Migrate streaming settings JSON to cinephage_api_* tables
 * Version 104: Drop vestigial indexer_definitions table
 * Version 105: Add delay_profile_assignment table for per-media delay profile selection
 * Version 106: Add required_formats to scoring profiles
 * Version 107: Migrate required formats to entries
 * Version 108: Add download_queue stalled_since column for stalled torrent tracking
 * Version 109: Add stalled_orphan tracking table
 * Version 110: Add storage_items, storage_item_server_links, storage_insights tables for unified storage tracking
 * Version 111: Add rename_history table for permanent file rename audit trail
 * Version 123: Add desired_qualities column to movies for multi-quality per-movie support
 * Version 124: Add movie_file_id to subtitles for per-file subtitle association
 * Version 125: Add api_token and remove_after_import columns to download_clients (debrid support)
 * Version 126: Add metadata_language and prefer_original_title columns to movies and series tables
 * Version 127: Add cinephage_api_config identity auto-sync columns (latest_version, latest_commit, auto_update)
 * Version 132: Add qBittorrent sequential download setting to download_clients
 * Version 133: Add import_failed and backfill canonical info hashes on download queue rows
 * Version 134: Store canonical info hashes on download history rows
 * Version 135: Deduplicate active download queue rows by client and info hash
 * Version 136: Add storage_items indexes on episode_file_id and movie_file_id
 * Version 137: Add allow_movies and allow_tv columns to download_clients for debrid content-type restriction
 * Version 138: Add arr_id_mappings table for the Radarr/Sonarr-compatible API layer's surrogate integer IDs
 * Version 139: Add arr_notification_configs table for arr-compat clients (Pulsarr, etc.) registering webhooks
 * Version 140: Language system reset - v2 language profiles, language_settings singleton, metadata mode/value columns
 * Version 141: Subtitle reconciliation/backoff - subtitles.last_checked_at, subtitle_search_state table, episode path-base rewrite
 * Version 142: Allow AniList/MAL title variants in alternate_titles (source CHECK extended, table rebuilt)
 * Version 143: Media-server stats language normalization - raw language provenance columns + canonicalized arrays on media_server_synced_items; epg_programs title_i18n/description_i18n/category_i18n JSON columns
 * Version 144: Add language_settings.prefer_original_title instance default (boolean, default 0)
 * Version 145: Drop deprecated per-item adaptive subtitle columns (movies/episodes failed_subtitle_attempts, first_subtitle_search_at)
 * Version 146: Per-item subtitle requirement overrides on movies/series/episodes + inheritance repair
 * Version 147: language_shortfall flags on movies/series (audio-preference verification)
 * Version 148: Acquisition intents + reservations - durable acquisition authority and slot exclusivity
 * Version 149: Import operations journal - durable multi-step import record for recovery and reports
 * Version 150: movie_files (movie_id, relative_path) unique index (legacy duplicates deduped)
 * Version 151: Language-system column guards - idempotent ALTERs for the m140-146 columns on legacy databases (episodes.wants_subtitles_override et al.)
 * Version 152: Drop the legacy subtitle_settings key-value table (superseded by language_settings + subtitle_providers)
 * Version 153: Backfill remove_after_import = 1 for existing non-debrid download clients
 * Version 154: library_jobs.acknowledged_at - dismiss failed background-import batches from Activity
 * Version 155: indexers.rate_limit_per_minute - manual per-indexer request cap override
 * Version 156: indexer_status.disabled_reason - distinguish quota_exhausted from consecutive-failure disables
 * Version 157: user_media_server_links - Cinephage account <-> media-server identity pairing (no tokens)
 * Version 158: user_preferences table; global calendar preferences migrated to the first admin
 * Version 159: Encrypt media_browser_servers.api_key at rest (AES-256-GCM under BETTER_AUTH_SECRET)
 * Version 160: Request system foundation - requests, user_request_settings, request_notifications tables
 * Version 161: Encrypt remaining plaintext credentials at rest (secret-field registry walk) and re-encode
 *   the legacy iv:tag:ct surfaces (user API key secrets, media-browser keys, debrid tokens) onto the
 *   versioned cphg1 envelope
 * Version 162: Add lastActiveAt columns to session and user for throttled last-active tracking.
 *   The user-level column preserves activity history after a session is revoked, since
 *   revocation hard-deletes the session row
 * Version 163: Repair episodes whose season_id is null or dangling (reuses or creates the right
 *   season row). EpisodeMonitoredSpecification used to fail open on a broken season link,
 *   treating those episodes as monitored regardless of the season's real state; this both
 *   fixes existing data and pairs with the specification now failing closed instead
 * Version 164: Add `transferMode` column to `download_queue` and `download_history`.
 * Version 165: Add `origin` column to `download_queue` (marks Unmatched-tab
 *   track/enroll rows so unmatching a movie/series can't mistake a legitimate
 *   arr_push-pushed grab for one of its own rows).
 * Version 166: scoring_profiles.allowed_indexers - per-profile indexer allowlist
 *   (NULL = all indexers, preserving pre-existing behavior).
 * Version 167: livetv_channels.cinephage_data - Cinephage Live channel metadata
 *   (taxonomy category + country code from the Cinephage API).
 * Version 168: cinephage_api_config per-install gateway key columns
 *   (install_id / api_key / api_key_prefix / registration_email).
 * Version 169: indexer_status.cookies - unwrap the JSON-encoded credential
 *   envelopes the old JSON-mode app path stored; the column is plain text
 *   (raw `cphg1.` envelope) from here on.
 * Version 170: release_events - per-region, per-type release moments; the
 *   source of truth behind availability and the calendar.
 * Version 171: series.air_time / airs_days / air_tz - broadcast schedule from
 *   TVDB, which is the only provider that reports an air time.
 * Version 173: movies.consecutive_failure_count, episodes.consecutive_failure_count -
 *   per-item consecutive failed grab/import counter, independent of which
 *   release was tried, powering the missing-content search failure cap.
 *   Numbered 173 (not 172) because 172 was taken on origin/dev by an
 *   independently-developed, since-discarded search_state table.
 * Version 174: movies.auto_search_paused, episodes.auto_search_paused - lets a
 *   user pause auto-search for a single item, independent of `monitored` and
 *   the (missing-content-only) failure cap.
 * Version 175: monitoring_history.indexer_id / indexer_name - attributes a
 *   grabbed release to the indexer that supplied it.
 * Version 176: monitoring_history.indexers_queried - how many distinct
 *   indexers answered the search, regardless of outcome.
 * Version 177: drop the search_state table left behind by the discarded
 *   retry-state model: its migration is gone, so upgraded installs kept the
 *   table and its rows forever while fresh installs never create it.
 * Version 178: notification_connections / notification_deliveries - external
 *   notification agents (webhook, Discord, Pushover, ntfy) with per-connection
 *   event subscriptions, failure backoff and a capped delivery log.
 * Version 179: notification_deliveries.message - the rendered message is kept
 *   so a failed attempt can be retried exactly and the log can be read.
 * Version 180: music library tables - media_items (shared identity row for the
 *   non-video kinds), artists, albums, tracks, track_files. Additive only: no
 *   existing table is rebuilt, and nothing reads them yet.
 * Version 181: widen the media_type CHECK to include 'music' on libraries,
 *   smart_lists, smart_list_items, stream_extraction_cache and
 *   alternate_titles. SQLite cannot alter a CHECK, so v181 rebuilds those five
 *   tables from their live DDL.
 * Version 182: download_queue.media_item_id - a music (and later book) grab is
 *   stored against the spine identity instead of growing another movie/series
 *   column pair. Additive ALTER, no rebuild.
 * Version 183: download_clients.category_map - per-kind download categories as
 *   JSON, backfilled from movie_category/tv_category, so a new media kind reads
 *   the map instead of gaining another column.
 * Version 187: scoring_profiles.music_allow_fallback / music_min_size_mb /
 *   music_max_size_mb - a music profile's own fallback switch and size bounds.
 *   `upgrades_allowed` is video semantics and stays video-only.
 * Version 188: download_history.media_item_id - finished music grabs need the
 *   same spine identity the queue row already carries, or Activity cannot name
 *   the album after import. Additive ALTER, no rebuild.
 * Version 191: blocklist.album_id - a failed album import's release can be
 *   remembered per album and skipped by the music search.
 * Version 192: albums.genres - MusicBrainz release-group genres for the album
 *   page, refreshed with the release group.
 * Version 198: music_import_jobs - the recipe and outcome of a playlist import,
 *              so a big import survives a restart.
 * Version 197: music_lookup_cache - MusicBrainz answers reused across playlist
 *              resolves (one request per second is the ceiling).
 * Version 193: music_scan_issues - folders a music scan could not identify, so
 *   they get a review queue like unmatched video files.
 * Version 194: albums.release_date - the full first-release date the calendar
 *   needs; `year` cannot place an album on a day.
 * Version 195: synced track identity - artist_name/album_name so media-server
 *   stats can group music without a TMDB id.
 * Version 196: monitoring_history.media_item_id - the album a music search
 *   attempt acted on, so the Searches tab can resolve it.
 * Version 199: tracks.monitored - a playlist import can bring a whole album
 *   but only want the song that was on the list.
 * Version 201: smart_list_items music identity - tmdb_id becomes nullable and
 *   the row carries mbid/artist/album/cover, so one list table holds both TMDB
 *   items and MusicBrainz albums. SQLite cannot drop NOT NULL in place, so this
 *   rebuilds the table from its live DDL (same pattern as v181).
 * Version 203: download_queue.swarm_health + dead_download_searches - dead
 *   torrent detection keeps its clock and strikes across restarts, and the
 *   search after a dead download runs at most once per item per day.
 * Version 204: media_browser_servers.plex_sign_in - "Sign in with Plex" is an
 *   explicit per-server opt-in, off by default.
 * Version 205: tracks.stream_miss_at - when the provider last failed to match
 *   this track, so a hopeless match is not retried on every album warm.
 * Version 206: epg_programs.dvr_metadata - optional source XMLTV episode and airing details.
 * Version 207: assign and enforce unique Live TV lineup channel numbers.
 * Version 208: language_settings.extract_embedded_text_subtitles and
 *   extract_embedded_image_subtitles - write a matching embedded subtitle
 *   track out as a sidecar before searching providers (both off by default).
 * Version 209: language_settings.max_download_attempts - how many subtitle
 *   candidates one requirement may try after a download fails (default 3).
 * Version 210: opt-in media_browser_servers.jellyfin_sign_in, .emby_sign_in; one explicit opt-in per provider.
 * Version 211: explicit episode-ordering sources - series.episode_ordering ('tmdb',
 *   'tmdb_group', 'tvmaze', 'tvdb', 'imdb'), series.tvmaze_id, and
 *   libraries.default_episode_ordering for series added to a TV library.
 * Version 213: movie_files/episode_files.is_placeholder and requests.stream_now - the
 *   Stream + Download placeholder marker and the request flag that asks for one.
 * Version 212: requests.scoring_profile_id - the quality profile a requester picked
 *   (NULL = library/default profile, the pre-existing behavior).
 * Version 215: media_segments - typed intro/recap/credits/preview ranges per library
 *   file, derived from container chapters (Skip Intro / Credits).
 * Version 216: livetv_accounts.allow_local_network - opt-in per account to allow its
 *   streams to resolve to an RFC1918 LAN address at stream time (default off).
 * Version 217: media_segments unique (kind, file_id, type, start_sec) - first-play
 *   derivation must not insert the same range twice under concurrent negotiation.
 * Version 218: language_settings.count_embedded_subtitles - embedded subtitle tracks
 *   satisfy subtitle requirements (off by default).
 * Version 219: pending_releases.minimum_ratio, .minimum_seed_time - the tracker's own
 *   seeding rule, kept while a delay profile holds the release back.
 * Version 220: scoring_profiles.music_upgrade_until - the rung up to which a music profile
 *   replaces files an album already has (NULL = never, the behaviour before it).
 * Version 221: notification_connections.user_id - a connection one user set up for
 *   their own notifications. NULL = instance-wide, as every one was before.
 * Version 222: media_reports - problems users report on a movie, series or album,
 *   and the admin's answer.
 * Version 223: watchlist_accounts / watchlist_items - the Trakt and Plex watchlists users
 * follow, and which of their titles were already turned into requests.
 * Version 224: cleanup_rules / cleanup_items / cleanup_keeps - rules that delete what was
 * watched or never played, what they are about to delete, and what they must leave alone.
 * Version 225: desired_resolution on requests and series - the resolution a requester picked, and the one a show is limited to
 * Version 226: twoFactor table and user.twoFactorEnabled for two-factor sign-in
 * Version 227: livetv_recordings / livetv_recording_rules - Live TV programmes that are recorded,
 * and those of which every airing is.
 * Version 228: per-user quality choices on user_request_settings, and max_resolution on requests,
 * movies and series - the resolution ceiling of a requester and of a title
 * Version 229: unmatched_files.parsed_artist - parsed artist name for unmatched music
 *   folders, alongside the existing parsedTitle/parsedYear columns.
 * Version 218: music_catalog_artists / music_catalog_albums - compressed local copy
 *   of MusicBrainz for library artists.
 * Version 219: artists.link_state - why an artist has no MusicBrainz id.
 * Version 236: grab_reason on download_queue, download_history and pending_releases - why a
 *   release was grabbed - and download_history.is_upgrade.
 * Version 237: user_hidden_libraries - the libraries an admin hides from an account.
 * Version 238: scoring_profiles.accepted_format_ids - formats whose score came with an app
 *   update an admin accepted.
 * Version 239: music listening - track_files loudness columns (integrated_lufs,
 *   true_peak_dbfs, loudness_range_lu, analyzed_at), music_lyrics, music_play_state,
 *   music_playlists, music_playlist_items.
 * Version 240: download_history.imported_files - source and library path of every imported file.
 * Version 241: seasons.monitored_by_episode - the season is only on for single episodes a
 *   Radarr/Sonarr API client asked for.
 * Version 242: nntp_servers.allow_invalid_certs - skip TLS certificate verification for a
 *   self-signed news server (off by default).
 * Version 243: indexers.daily_request_limit / daily_grab_limit - the user's daily limits of an
 *   indexer - and what was used of them on indexer_status (usage_day, requests_today, grabs_today).
 * Version 244: indexers.enable_release_feed - whether the release feed sync asks the indexer.
 * Version 245: devices table (user-visible device identity) and session.deviceId - the auth
 *   session is only a credential; devices are the list the profile page shows.
 * Version 246: smart_lists.user_id (per-user listening list owner) and smart_list_items
 *   music_item_kind / release_group_mbid (one wanted song inside a release group).
 * Version 247: smart_lists.auto_add_limit - how many items one refresh may auto-add.
 * Version 248: media_likes table - one row per (user, media kind, media id) the account liked.
 * Version 249: smart_lists.add_scope (music add scope) and smart_list_refresh_history
 *   albums_auto_added / tracks_auto_added (music auto-add breakdown).
 * Version 250: download_queue.seed_time_goal - the minutes a torrent was asked to seed, for
 *   clients that cannot stop at a time themselves.
 */
export const CURRENT_SCHEMA_VERSION = 250;

/**
 * Seed rows for the *legacy* backfill in migration 078 only.
 *
 * Frozen on purpose: migration 140 rebuilds `libraries` with a hardcoded
 * ('movie','tv') CHECK, so a new media kind added here makes a fresh install
 * fail that migration. Live system libraries come from `SYSTEM_LIBRARY_DEFS`
 * in `LibraryEntityService`, which runs after the schema is current.
 */
export const SYSTEM_LIBRARY_SEEDS = [
	{
		id: 'lib-movies-standard',
		slug: 'movies',
		sortOrder: 0,
		mediaType: 'movie',
		mediaSubType: 'standard',
		systemKey: 'movies_standard'
	},
	{
		id: 'lib-movies-anime',
		slug: 'anime-movies',
		sortOrder: 10,
		mediaType: 'movie',
		mediaSubType: 'anime',
		systemKey: 'movies_anime'
	},
	{
		id: 'lib-tv-standard',
		slug: 'tv-shows',
		sortOrder: 0,
		mediaType: 'tv',
		mediaSubType: 'standard',
		systemKey: 'tv_standard'
	},
	{
		id: 'lib-tv-anime',
		slug: 'anime-series',
		sortOrder: 10,
		mediaType: 'tv',
		mediaSubType: 'anime',
		systemKey: 'tv_anime'
	}
] as const;

const TABLE_DEFINITIONS: string[] = [
	`CREATE TABLE IF NOT EXISTS "release_events" (
		"id" text PRIMARY KEY NOT NULL,
		"media_type" text NOT NULL,
		"media_id" text NOT NULL,
		"kind" text NOT NULL,
		"region" text NOT NULL DEFAULT 'US',
		"platform" text,
		"release_date" text NOT NULL,
		"release_time" text,
		"timezone" text,
		"source" text NOT NULL,
		"source_id" text,
		"confidence" text NOT NULL DEFAULT 'confirmed',
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL
	)`,

	// Core tables (no foreign keys)

	// Better Auth tables - we manage these to have full control over schema
	// Better Auth expects camelCase column names
	...BETTER_AUTH_TABLE_DEFINITIONS.map(({ sql }) => sql),

	`CREATE TABLE IF NOT EXISTS "devices" (
		"id" text PRIMARY KEY NOT NULL,
		"userId" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"deviceKey" text NOT NULL,
		"name" text NOT NULL,
		"type" text NOT NULL DEFAULT 'web',
		"platform" text,
		"appVersion" text,
		"createdAt" text NOT NULL,
		"lastSeenAt" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "settings" (
		"key" text PRIMARY KEY NOT NULL,
		"value" text NOT NULL
	)`,

	// Migration tracking table - tracks each migration individually
	`CREATE TABLE IF NOT EXISTS "schema_migrations" (
		"version" integer PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"checksum" text NOT NULL,
		"applied_at" text NOT NULL,
		"execution_time_ms" integer,
		"success" integer DEFAULT 1
	)`,

	`CREATE TABLE IF NOT EXISTS "scoring_profiles" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"description" text,
		"tags" text,
		"upgrades_allowed" integer DEFAULT true,
		"min_score" integer DEFAULT 0,
		"upgrade_until_score" integer DEFAULT -1,
		"min_score_increment" integer DEFAULT 0,
		"resolution_order" text,
		"format_scores" text,
		"allowed_protocols" text,
		"is_default" integer DEFAULT false,
		"movie_min_size_gb" real,
		"movie_max_size_gb" real,
		"episode_min_size_mb" real,
		"episode_max_size_mb" real,
		"is_built_in" integer DEFAULT 0,
		"min_resolution" text,
		"max_resolution" text,
		"allowed_sources" text,
		"excluded_sources" text,
		"required_formats" text,
		"prevent_downgrades" integer DEFAULT 0,
		"allowed_indexers" text,
		"media_kind" text DEFAULT 'video',
		"music_tiers" text,
		"music_allow_fallback" integer DEFAULT true,
		"music_min_size_mb" real,
		"music_max_size_mb" real,
		"music_upgrade_until" integer,
		"accepted_format_ids" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "profile_size_limits" (
		"profile_id" text PRIMARY KEY NOT NULL,
		"movie_min_size_gb" real,
		"movie_max_size_gb" real,
		"episode_min_size_mb" real,
		"episode_max_size_mb" real,
		"is_default" integer DEFAULT false,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "custom_formats" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"description" text,
		"category" text NOT NULL DEFAULT 'other',
		"tags" text,
		"conditions" text,
		"enabled" integer DEFAULT true,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "external_id_cache" (
		"tmdb_id" integer NOT NULL,
		"media_type" text NOT NULL,
		"imdb_id" text,
		"tvdb_id" integer,
		"cached_at" text,
		PRIMARY KEY ("tmdb_id", "media_type")
	)`,

	`CREATE TABLE IF NOT EXISTS "download_clients" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"implementation" text NOT NULL,
		"enabled" integer DEFAULT true,
		"host" text NOT NULL,
		"port" integer NOT NULL,
		"use_ssl" integer DEFAULT false,
		"username" text,
		"password" text,
		"url_base" text,
		"mount_mode" text,
		"api_token" text,
		"remove_after_import" integer DEFAULT 0,
		"movie_category" text DEFAULT 'movies',
		"tv_category" text DEFAULT 'tv',
		"category_map" text,
		"recent_priority" text DEFAULT 'normal',
		"older_priority" text DEFAULT 'normal',
		"initial_state" text DEFAULT 'start',
		"seed_ratio_limit" text,
		"seed_time_limit" integer,
		"sequential_download" integer DEFAULT 0,
		"download_path_local" text,
		"download_path_remote" text,
		"temp_path_local" text,
		"temp_path_remote" text,
		"priority" integer DEFAULT 1,
		"health" text DEFAULT 'healthy',
		"consecutive_failures" integer DEFAULT 0,
		"last_success" text,
		"last_failure" text,
		"last_failure_message" text,
		"last_checked_at" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "root_folders" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"path" text NOT NULL UNIQUE,
		"media_type" text NOT NULL,
		"media_sub_type" text DEFAULT 'standard' NOT NULL,
		"is_default" integer DEFAULT false,
		"read_only" integer DEFAULT false,
		"preserve_symlinks" integer DEFAULT false,
		"default_monitored" integer DEFAULT true,
		"free_space_bytes" integer,
		"total_space_bytes" integer,
		"last_checked_at" text,
		"created_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "libraries" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"slug" text NOT NULL UNIQUE,
		"media_type" text NOT NULL CHECK ("media_type" IN ('movie', 'tv', 'music')),
		"media_sub_type" text DEFAULT 'custom' NOT NULL CHECK ("media_sub_type" IN ('standard', 'anime', 'custom')),
		"is_system" integer DEFAULT false NOT NULL,
		"system_key" text UNIQUE,
		"is_default" integer DEFAULT false NOT NULL,
		"default_root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"default_monitored" integer DEFAULT true NOT NULL,
		"default_search_on_add" integer DEFAULT true NOT NULL,
		"default_wants_subtitles" integer DEFAULT true NOT NULL,
		"language_profile_id" text,
		"sort_order" integer DEFAULT 0 NOT NULL,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "library_root_folders" (
		"library_id" text NOT NULL REFERENCES "libraries"("id") ON DELETE CASCADE,
		"root_folder_id" text NOT NULL REFERENCES "root_folders"("id") ON DELETE CASCADE,
		"is_default" integer DEFAULT false NOT NULL,
		"created_at" text,
		PRIMARY KEY ("library_id", "root_folder_id")
	)`,

	`CREATE TABLE IF NOT EXISTS "language_profiles" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"audio" text NOT NULL,
		"subtitles" text NOT NULL,
		"cutoff_rank" integer,
		"minimum_score" integer DEFAULT 70 NOT NULL,
		"upgrades_allowed" integer DEFAULT true,
		"created_at" text,
		"updated_at" text
	)`,

	// Language Settings - singleton row (id = 'singleton'); default_profile_id is
	// the only default-profile authority (no is_default on language_profiles)
	`CREATE TABLE IF NOT EXISTS "language_settings" (
		"id" text PRIMARY KEY NOT NULL DEFAULT 'singleton',
		"default_profile_id" text,
		"metadata_locale" text DEFAULT 'en-US' NOT NULL,
		"region" text DEFAULT 'US' NOT NULL,
		"discover_original_filter" text,
		"unknown_subtitle_policy" text DEFAULT 'und' NOT NULL,
		"assumed_language" text,
		"auto_sync_subtitles" integer DEFAULT true NOT NULL,
		"prefer_original_title" integer DEFAULT 0 NOT NULL,
		"extract_embedded_text_subtitles" integer DEFAULT 0 NOT NULL,
		"extract_embedded_image_subtitles" integer DEFAULT 0 NOT NULL,
		"count_embedded_subtitles" integer DEFAULT 0 NOT NULL,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "delay_profiles" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"sort_order" integer DEFAULT 0 NOT NULL,
		"enabled" integer DEFAULT true,
		"usenet_delay" integer DEFAULT 0 NOT NULL,
		"torrent_delay" integer DEFAULT 0 NOT NULL,
		"quality_delays" text,
		"quality_profile_id" text REFERENCES "scoring_profiles"("id") ON DELETE SET NULL,
		"preferred_protocol" text,
		"tags" text,
		"bypass_if_highest_quality" integer DEFAULT true,
		"bypass_if_above_score" integer,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "subtitle_providers" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"implementation" text NOT NULL,
		"enabled" integer DEFAULT true,
		"priority" integer DEFAULT 25,
		"api_key" text,
		"username" text,
		"password" text,
		"settings" text,
		"requests_per_minute" integer DEFAULT 60,
		"last_error" text,
		"last_error_at" text,
		"consecutive_failures" integer DEFAULT 0,
		"throttled_until" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "library_settings" (
		"key" text PRIMARY KEY NOT NULL,
		"value" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "resolution_categories" (
		"id" text PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
		"label" text NOT NULL,
		"min_width" integer NOT NULL DEFAULT 0,
		"min_height" integer NOT NULL DEFAULT 0,
		"search_terms" text,
		"is_fallback" integer DEFAULT 0,
		"created_at" text NOT NULL DEFAULT (datetime('now'))
	)`,
	`CREATE TABLE IF NOT EXISTS "duplicate_group_suppression" (
		"id" text PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
		"library_id" text REFERENCES "libraries"("id") ON DELETE CASCADE,
		"signature" text NOT NULL,
		"signature_type" text NOT NULL,
		"dismissed_at" text NOT NULL DEFAULT (datetime('now')),
		"created_at" text NOT NULL DEFAULT (datetime('now'))
	)`,
	`CREATE TABLE IF NOT EXISTS "library_pattern_config" (
		"id" text PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
		"library_id" text REFERENCES "libraries"("id") ON DELETE CASCADE,
		"scope" text NOT NULL,
		"ignore_defaults_enabled" integer NOT NULL DEFAULT 1,
		"ignore_user_patterns" text,
		"bonus_patterns" text,
		"structure_mode" text,
		"structure_config" text,
		"created_at" text NOT NULL DEFAULT (datetime('now')),
		"updated_at" text NOT NULL DEFAULT (datetime('now'))
	)`,
	`CREATE TABLE IF NOT EXISTS "naming_settings" (
		"key" text PRIMARY KEY NOT NULL,
		"value" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "naming_presets" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"description" text,
		"config" text NOT NULL,
		"is_built_in" integer DEFAULT false,
		"created_at" integer
	)`,

	`CREATE TABLE IF NOT EXISTS "monitoring_settings" (
		"key" text PRIMARY KEY NOT NULL,
		"value" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "captcha_solver_settings" (
		"key" text PRIMARY KEY NOT NULL,
		"value" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "task_history" (
		"id" text PRIMARY KEY NOT NULL,
		"task_id" text NOT NULL,
		"status" text NOT NULL,
		"results" text,
		"errors" text,
		"started_at" text,
		"completed_at" text
	)`,

	// Task Settings - stores per-task configuration (enabled, intervals, etc.)
	`CREATE TABLE IF NOT EXISTS "task_settings" (
		"id" text PRIMARY KEY NOT NULL,
		"enabled" integer DEFAULT 1 NOT NULL,
		"interval_hours" real,
		"min_interval_hours" real DEFAULT 0.25 NOT NULL,
		"last_run_at" text,
		"next_run_at" text,
		"created_at" text,
		"updated_at" text
	)`,

	// Cinephage API subsystem - singleton config row (id is always 1)
	`CREATE TABLE IF NOT EXISTS "cinephage_api_config" (
		"id" integer PRIMARY KEY NOT NULL DEFAULT 1 CHECK ("id" = 1),
		"enabled" integer DEFAULT 1 NOT NULL,
		"base_url" text NOT NULL DEFAULT 'https://api.cinephage.net',
		"version_override" text,
		"commit_override" text,
		"auto_update" integer DEFAULT 1 NOT NULL,
		"latest_version" text,
		"latest_commit" text,
		"updated_at" text
	)`,

	// Cinephage API subsystem - per-module state (one row per feature module)
	`CREATE TABLE IF NOT EXISTS "cinephage_api_modules" (
		"module_id" text PRIMARY KEY NOT NULL,
		"enabled" integer DEFAULT 1 NOT NULL,
		"settings" text NOT NULL DEFAULT '{}',
		"last_error" text,
		"updated_at" text
	)`,

	// Tables with foreign keys to root_folders, scoring_profiles, quality_presets
	`CREATE TABLE IF NOT EXISTS "indexers" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"definition_id" text NOT NULL,
		"enabled" integer DEFAULT true,
		"is_built_in" integer DEFAULT 0 NOT NULL,
		"base_url" text NOT NULL,
		"alternate_urls" text,
		"priority" integer DEFAULT 25,
		"enable_automatic_search" integer DEFAULT true,
		"enable_interactive_search" integer DEFAULT true,
		"settings" text,
		"protocol_settings" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "indexer_status" (
		"indexer_id" text PRIMARY KEY NOT NULL REFERENCES "indexers"("id") ON DELETE CASCADE,
		"health" text DEFAULT 'healthy' NOT NULL CHECK ("health" IN ('healthy', 'warning', 'failing', 'disabled')),
		"consecutive_failures" integer DEFAULT 0 NOT NULL,
		"total_requests" integer DEFAULT 0 NOT NULL,
		"total_failures" integer DEFAULT 0 NOT NULL,
		"is_disabled" integer DEFAULT false NOT NULL,
		"disabled_at" text,
		"disabled_until" text,
		"last_success" text,
		"last_failure" text,
		"last_error_message" text,
		"avg_response_time" integer,
		"recent_failures" text DEFAULT '[]',
		"cookies" text,
		"cookies_expiration_date" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "movies" (
		"id" text PRIMARY KEY NOT NULL,
		"tmdb_id" integer NOT NULL UNIQUE,
		"imdb_id" text,
		"title" text NOT NULL,
		"original_title" text,
		"year" integer,
		"overview" text,
		"poster_path" text,
		"backdrop_path" text,
		"runtime" integer,
		"genres" text,
		"path" text NOT NULL,
		"library_id" text REFERENCES "libraries"("id") ON DELETE SET NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"scoring_profile_id" text REFERENCES "scoring_profiles"("id") ON DELETE SET NULL,
		"desired_qualities" text,
		"max_resolution" text,
		"language_profile_id" text,
		"subtitle_requirements_override" text,
		"monitored" integer DEFAULT true,
		"minimum_availability" text DEFAULT 'released',
		"added" text,
		"has_file" integer DEFAULT false,
		"wants_subtitles" integer DEFAULT true,
		"last_search_time" text,
		"consecutive_failure_count" integer NOT NULL DEFAULT 0,
		"auto_search_paused" integer NOT NULL DEFAULT 0,
		"tmdb_collection_id" integer,
		"collection_name" text,
		"release_date" text,
		"download_release_date" text,
		"download_release_type" text,
		"digital_release_date" text,
		"physical_release_date" text,
		"availability_delay" integer NOT NULL DEFAULT 0,
		"metadata_language" text,
		"original_language" text,
		"metadata_language_mode" text DEFAULT 'inherit' NOT NULL,
		"metadata_language_value" text,
		"prefer_original_title" integer DEFAULT 0
	)`,

	`CREATE TABLE IF NOT EXISTS "movie_files" (
		"id" text PRIMARY KEY NOT NULL,
		"movie_id" text NOT NULL REFERENCES "movies"("id") ON DELETE CASCADE,
		"relative_path" text NOT NULL,
		"size" integer,
		"date_added" text,
		"scene_name" text,
		"release_group" text,
		"quality" text,
		"media_info" text,
		"edition" text,
		"languages" text,
		"info_hash" text,
		"last_seen_scan_id" text,
		"is_placeholder" integer NOT NULL DEFAULT 0
	)`,

	`CREATE TABLE IF NOT EXISTS "series" (
		"id" text PRIMARY KEY NOT NULL,
		"tmdb_id" integer NOT NULL UNIQUE,
		"tvdb_id" integer,
		"imdb_id" text,
		"title" text NOT NULL,
		"original_title" text,
		"year" integer,
		"overview" text,
		"poster_path" text,
		"backdrop_path" text,
		"status" text,
		"network" text,
		"genres" text,
		"path" text NOT NULL,
		"library_id" text REFERENCES "libraries"("id") ON DELETE SET NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"scoring_profile_id" text REFERENCES "scoring_profiles"("id") ON DELETE SET NULL,
		"desired_resolution" text,
		"max_resolution" text,
		"language_profile_id" text,
		"subtitle_requirements_override" text,
		"monitored" integer DEFAULT true,
		"monitor_new_items" text DEFAULT 'all',
		"monitor_specials" integer DEFAULT false,
		"season_folder" integer DEFAULT true,
		"series_type" text DEFAULT 'standard',
		"added" text,
		"episode_count" integer DEFAULT 0,
		"episode_file_count" integer DEFAULT 0,
		"wants_subtitles" integer DEFAULT true,
		"first_air_date" text,
		"air_time" text,
		"airs_days" text,
		"air_tz" text,
		"episode_group_id" text,
		"metadata_language" text,
		"original_language" text,
		"metadata_language_mode" text DEFAULT 'inherit' NOT NULL,
		"metadata_language_value" text,
		"prefer_original_title" integer DEFAULT 0
	)`,

	`CREATE TABLE IF NOT EXISTS "seasons" (
		"id" text PRIMARY KEY NOT NULL,
		"series_id" text NOT NULL REFERENCES "series"("id") ON DELETE CASCADE,
		"season_number" integer NOT NULL,
		"monitored" integer DEFAULT true,
		"name" text,
		"overview" text,
		"poster_path" text,
		"air_date" text,
		"episode_count" integer DEFAULT 0,
		"episode_file_count" integer DEFAULT 0
	)`,

	`CREATE TABLE IF NOT EXISTS "episodes" (
		"id" text PRIMARY KEY NOT NULL,
		"series_id" text NOT NULL REFERENCES "series"("id") ON DELETE CASCADE,
		"season_id" text REFERENCES "seasons"("id") ON DELETE SET NULL,
		"tmdb_id" integer,
		"tvdb_id" integer,
		"season_number" integer NOT NULL,
		"episode_number" integer NOT NULL,
		"absolute_episode_number" integer,
		"title" text,
		"overview" text,
		"air_date" text,
		"runtime" integer,
		"monitored" integer DEFAULT true,
		"has_file" integer DEFAULT false,
		"wants_subtitles_override" integer,
		"subtitle_requirements_override" text,
		"last_search_time" text,
		"consecutive_failure_count" integer NOT NULL DEFAULT 0,
		"auto_search_paused" integer NOT NULL DEFAULT 0
)`,

	`CREATE TABLE IF NOT EXISTS "episode_files" (
		"id" text PRIMARY KEY NOT NULL,
		"series_id" text NOT NULL REFERENCES "series"("id") ON DELETE CASCADE,
		"season_number" integer NOT NULL,
		"episode_ids" text,
		"relative_path" text NOT NULL,
		"size" integer,
		"date_added" text,
		"scene_name" text,
		"release_group" text,
		"edition" text,
		"release_type" text,
		"quality" text,
		"media_info" text,
		"languages" text,
		"info_hash" text,
		"last_seen_scan_id" text,
		"is_placeholder" integer NOT NULL DEFAULT 0
	)`,

	`CREATE TABLE IF NOT EXISTS "alternate_titles" (
		"id" integer PRIMARY KEY AUTOINCREMENT,
		"media_type" text NOT NULL CHECK ("media_type" IN ('movie', 'series', 'music')),
		"media_id" text NOT NULL,
		"title" text NOT NULL,
		"clean_title" text NOT NULL,
		"source" text NOT NULL CHECK ("source" IN ('tmdb', 'user', 'anilist', 'mal')),
		"language" text,
		"country" text,
		"created_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "unmatched_files" (
		"id" text PRIMARY KEY NOT NULL,
		"path" text NOT NULL UNIQUE,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE CASCADE,
		"media_type" text NOT NULL,
		"size" integer,
		"parsed_title" text,
		"parsed_year" integer,
		"parsed_season" integer,
		"parsed_episode" integer,
		"suggested_matches" text,
		"reason" text,
		"discovered_at" text,
		"last_seen_scan_id" text,
		"correlation_id" text,
		"ambiguity_margin" real
	)`,

	`CREATE TABLE IF NOT EXISTS "library_scan_history" (
		"id" text PRIMARY KEY NOT NULL,
		"scan_type" text NOT NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"status" text NOT NULL,
		"started_at" text,
		"completed_at" text,
		"files_scanned" integer DEFAULT 0,
		"files_added" integer DEFAULT 0,
		"files_updated" integer DEFAULT 0,
		"files_removed" integer DEFAULT 0,
		"unmatched_files" integer DEFAULT 0,
		"error_message" text
	)`,

	`CREATE TABLE IF NOT EXISTS "library_jobs" (
		"id" text PRIMARY KEY NOT NULL,
		"type" text NOT NULL,
		"status" text DEFAULT 'queued' NOT NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"parent_job_id" text,
		"dedupe_key" text,
		"phase" text DEFAULT 'queued' NOT NULL,
		"progress_current" integer DEFAULT 0 NOT NULL,
		"progress_total" integer,
		"files_found" integer DEFAULT 0 NOT NULL,
		"files_processed" integer DEFAULT 0 NOT NULL,
		"files_added" integer DEFAULT 0 NOT NULL,
		"files_updated" integer DEFAULT 0 NOT NULL,
		"files_removed" integer DEFAULT 0 NOT NULL,
		"unmatched_count" integer DEFAULT 0 NOT NULL,
		"error_message" text,
		"cancel_requested" integer DEFAULT false NOT NULL,
		"metadata" text,
		"started_at" text,
		"completed_at" text,
		"acknowledged_at" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "library_job_items" (
		"id" text PRIMARY KEY NOT NULL,
		"job_id" text NOT NULL REFERENCES "library_jobs"("id") ON DELETE CASCADE,
		"status" text DEFAULT 'queued' NOT NULL,
		"kind" text NOT NULL,
		"path" text,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"media_type" text,
		"attempts" integer DEFAULT 0 NOT NULL,
		"error_message" text,
		"metadata" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "download_queue" (
		"id" text PRIMARY KEY NOT NULL,
		"download_client_id" text NOT NULL REFERENCES "download_clients"("id") ON DELETE CASCADE,
		"download_id" text NOT NULL,
		"info_hash" text,
		"title" text NOT NULL,
		"indexer_id" text,
		"indexer_name" text,
		"download_url" text,
		"magnet_url" text,
		"protocol" text DEFAULT 'torrent' NOT NULL,
		"media_item_id" text REFERENCES "media_items"("id") ON DELETE SET NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE SET NULL,
		"series_id" text REFERENCES "series"("id") ON DELETE SET NULL,
		"episode_ids" text,
		"season_number" integer,
		"status" text DEFAULT 'queued' NOT NULL,
		"progress" text DEFAULT '0',
		"size" integer,
		"download_speed" integer DEFAULT 0,
		"upload_speed" integer DEFAULT 0,
		"eta" integer,
		"ratio" text DEFAULT '0',
		"client_download_path" text,
		"output_path" text,
		"imported_path" text,
		"quality" text,
		"added_at" text,
		"started_at" text,
		"completed_at" text,
		"imported_at" text,
		"error_message" text,
		"import_attempts" integer DEFAULT 0,
		"last_attempt_at" text,
		"is_automatic" integer DEFAULT false,
		"is_upgrade" integer DEFAULT false,
		"import_failed" integer NOT NULL DEFAULT 0,
		"swarm_health" text,
		"grab_reason" text,
		"seed_time_goal" integer
	)`,

	`CREATE TABLE IF NOT EXISTS "download_queue_tombstones" (
		"id" text PRIMARY KEY NOT NULL,
		"download_client_id" text NOT NULL REFERENCES "download_clients"("id") ON DELETE CASCADE,
		"protocol" text DEFAULT 'torrent' NOT NULL,
		"remote_id" text NOT NULL,
		"reason" text,
		"suppressed_until" text NOT NULL,
		"last_seen_at" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "dead_download_searches" (
		"target_key" text PRIMARY KEY NOT NULL,
		"searched_at" text NOT NULL
	)`,

	// Acquisition Intents + Reservations (v148) - durable acquisition
	// authority and per-slot exclusivity. See schema.ts docs.
	`CREATE TABLE IF NOT EXISTS "acquisition_intents" (
		"id" text PRIMARY KEY NOT NULL,
		"media_type" text NOT NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE SET NULL,
		"series_id" text REFERENCES "series"("id") ON DELETE SET NULL,
		"season_number" integer,
		"episode_ids" text,
		"quality_slot" text NOT NULL,
		"protocol" text NOT NULL,
		"identity_kind" text,
		"identity_value" text,
		"release_title" text NOT NULL,
		"indexer_id" text,
		"indexer_name" text,
		"upgrade_status" text,
		"decision" text,
		"source" text NOT NULL,
		"status" text DEFAULT 'active' NOT NULL,
		"queue_id" text,
		"error" text,
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL,
		"completed_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "acquisition_reservations" (
		"id" text PRIMARY KEY NOT NULL,
		"intent_id" text NOT NULL REFERENCES "acquisition_intents"("id") ON DELETE CASCADE,
		"target_key" text NOT NULL,
		"created_at" text NOT NULL,
		"released_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "import_operations" (
		"id" text PRIMARY KEY NOT NULL,
		"intent_id" text REFERENCES "acquisition_intents"("id") ON DELETE SET NULL,
		"queue_id" text,
		"media_type" text NOT NULL,
		"movie_id" text,
		"series_id" text,
		"episode_ids" text,
		"protocol" text,
		"destination_path" text NOT NULL,
		"new_file_id" text,
		"pending_old_file_ids" text,
		"failed_old_file_ids" text,
		"status" text DEFAULT 'staged' NOT NULL,
		"error" text,
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL,
		"completed_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "download_history" (
		"id" text PRIMARY KEY NOT NULL,
		"download_client_id" text,
		"download_client_name" text,
		"download_id" text,
		"info_hash" text,
		"title" text NOT NULL,
		"indexer_id" text,
		"indexer_name" text,
		"protocol" text,
		"media_item_id" text REFERENCES "media_items"("id") ON DELETE SET NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE SET NULL,
		"series_id" text REFERENCES "series"("id") ON DELETE SET NULL,
		"episode_ids" text,
		"season_number" integer,
		"status" text NOT NULL,
		"status_reason" text,
		"size" integer,
		"download_time_seconds" integer,
		"final_ratio" text,
		"quality" text,
		"imported_path" text,
		"movie_file_id" text REFERENCES "movie_files"("id") ON DELETE SET NULL,
		"episode_file_ids" text,
		"grabbed_at" text,
		"completed_at" text,
		"imported_at" text,
		"created_at" text,
		"is_upgrade" integer DEFAULT 0,
		"grab_reason" text
	)`,

	`CREATE TABLE IF NOT EXISTS "blocklist" (
		"id" text PRIMARY KEY NOT NULL,
		"title" text NOT NULL,
		"info_hash" text,
		"indexer_id" text REFERENCES "indexers"("id") ON DELETE SET NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
		"series_id" text REFERENCES "series"("id") ON DELETE CASCADE,
		"album_id" text REFERENCES "albums"("id") ON DELETE CASCADE,
		"episode_ids" text,
		"reason" text NOT NULL,
		"message" text,
		"source_title" text,
		"quality" text,
		"size" integer,
		"protocol" text,
		"created_at" text,
		"expires_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "blocked_media" (
		"id" text PRIMARY KEY NOT NULL,
		"tmdb_id" integer NOT NULL,
		"media_type" text NOT NULL,
		"title" text NOT NULL,
		"poster_path" text,
		"year" integer,
		"reason" text,
		"created_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "pending_releases" (
		"id" text PRIMARY KEY NOT NULL,
		"title" text NOT NULL,
		"info_hash" text,
		"indexer_id" text REFERENCES "indexers"("id") ON DELETE SET NULL,
		"download_url" text,
		"magnet_url" text,
		"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
		"series_id" text REFERENCES "series"("id") ON DELETE CASCADE,
		"episode_ids" text,
		"score" integer NOT NULL,
		"size" integer,
		"protocol" text NOT NULL,
		"quality" text,
		"delay_profile_id" text REFERENCES "delay_profiles"("id") ON DELETE SET NULL,
		"added_at" text,
		"process_at" text NOT NULL,
		"status" text DEFAULT 'pending' NOT NULL,
		"superseded_by" text,
		"grab_reason" text
	)`,

	`CREATE TABLE IF NOT EXISTS "monitoring_history" (
		"id" text PRIMARY KEY NOT NULL,
		"task_history_id" text REFERENCES "task_history"("id") ON DELETE CASCADE,
		"task_type" text NOT NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
		"series_id" text REFERENCES "series"("id") ON DELETE CASCADE,
		"season_number" integer,
		"episode_id" text REFERENCES "episodes"("id") ON DELETE CASCADE,
		"media_item_id" text REFERENCES "media_items"("id") ON DELETE CASCADE,
		"status" text NOT NULL,
		"releases_found" integer DEFAULT 0,
		"release_grabbed" text,
		"queue_item_id" text,
		"is_upgrade" integer DEFAULT false,
		"old_score" integer,
		"new_score" integer,
		"executed_at" text,
		"error_message" text,
		"indexer_id" text,
		"indexer_name" text,
		"indexers_queried" integer
	)`,

	`CREATE TABLE IF NOT EXISTS "subtitles" (
		"id" text PRIMARY KEY NOT NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
		"episode_id" text REFERENCES "episodes"("id") ON DELETE CASCADE,
		"movie_file_id" text REFERENCES "movie_files"("id") ON DELETE SET NULL,
		"relative_path" text NOT NULL,
		"language" text NOT NULL,
		"is_forced" integer DEFAULT false,
		"is_hearing_impaired" integer DEFAULT false,
		"format" text NOT NULL,
		"provider_id" text REFERENCES "subtitle_providers"("id") ON DELETE SET NULL,
		"provider_subtitle_id" text,
		"match_score" integer,
		"is_hash_match" integer DEFAULT false,
		"size" integer,
		"sync_offset" integer DEFAULT 0,
		"was_synced" integer DEFAULT false,
		"last_checked_at" text,
		"date_added" text,
		CHECK ((movie_id IS NOT NULL AND episode_id IS NULL) OR (movie_id IS NULL AND episode_id IS NOT NULL))
	)`,

	// Subtitle Search State - per-requirement adaptive backoff (m141). One row per
	// (owner, requirement_key) so a failure on one requirement does not gate the
	// others. requirement_key is the stable `tag|variant|accessibility` tuple.
	`CREATE TABLE IF NOT EXISTS "subtitle_search_state" (
		"owner_type" text NOT NULL,
		"owner_id" text NOT NULL,
		"requirement_key" text NOT NULL,
		"failed_attempts" integer NOT NULL DEFAULT 0,
		"first_search_at" text,
		"last_search_at" text,
		PRIMARY KEY ("owner_type", "owner_id", "requirement_key")
	)`,

	`CREATE TABLE IF NOT EXISTS "subtitle_history" (
		"id" text PRIMARY KEY NOT NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE SET NULL,
		"episode_id" text REFERENCES "episodes"("id") ON DELETE SET NULL,
		"action" text NOT NULL,
		"language" text NOT NULL,
		"provider_id" text,
		"provider_name" text,
		"provider_subtitle_id" text,
		"match_score" integer,
		"was_hash_match" integer DEFAULT false,
		"replaced_subtitle_id" text,
		"error_message" text,
		"created_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "subtitle_blacklist" (
		"id" text PRIMARY KEY NOT NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
		"episode_id" text REFERENCES "episodes"("id") ON DELETE CASCADE,
		"provider_id" text REFERENCES "subtitle_providers"("id") ON DELETE CASCADE,
		"provider_subtitle_id" text NOT NULL,
		"reason" text,
		"language" text NOT NULL,
		"created_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "smart_lists" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"description" text,
		"media_type" text NOT NULL CHECK ("media_type" IN ('movie', 'tv', 'music')),
		"user_id" text,
		"enabled" integer DEFAULT true,
		"filters" text NOT NULL,
		"sort_by" text DEFAULT 'popularity.desc',
		"item_limit" integer DEFAULT 100 NOT NULL,
		"exclude_in_library" integer DEFAULT true,
		"show_upgradeable_only" integer DEFAULT false,
		"excluded_tmdb_ids" text DEFAULT '[]',
		"scoring_profile_id" text REFERENCES "scoring_profiles"("id") ON DELETE SET NULL,
		"auto_add_behavior" text DEFAULT 'disabled' CHECK ("auto_add_behavior" IN ('disabled', 'add_only', 'add_and_search')),
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"auto_add_monitored" integer DEFAULT true,
		"auto_add_limit" integer DEFAULT 10 NOT NULL,
		"add_scope" text CHECK ("add_scope" IN ('track', 'album', 'artist')),
		"minimum_availability" text DEFAULT 'released',
		"wants_subtitles" integer DEFAULT true,
		"language_profile_id" text,
		"refresh_interval_hours" integer DEFAULT 24 NOT NULL,
		"last_refresh_time" text,
		"last_refresh_status" text,
		"last_refresh_error" text,
		"next_refresh_time" text,
		"cached_item_count" integer DEFAULT 0,
		"items_in_library" integer DEFAULT 0,
		"items_auto_added" integer DEFAULT 0,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "smart_list_items" (
		"id" text PRIMARY KEY NOT NULL,
		"smart_list_id" text NOT NULL REFERENCES "smart_lists"("id") ON DELETE CASCADE,
		"media_type" text NOT NULL CHECK ("media_type" IN ('movie', 'tv', 'music')),
		"tmdb_id" integer,
		"mbid" text,
		"music_item_kind" text,
		"release_group_mbid" text,
		"artist_name" text,
		"artist_mbid" text,
		"album_id" text REFERENCES "albums"("id") ON DELETE SET NULL,
		"cover_url" text,
		"track_count" integer,
		"primary_type" text,
		"title" text NOT NULL,
		"original_title" text,
		"overview" text,
		"poster_path" text,
		"backdrop_path" text,
		"release_date" text,
		"year" integer,
		"vote_average" text,
		"vote_count" integer,
		"popularity" text,
		"genre_ids" text,
		"original_language" text,
		"movie_id" text REFERENCES "movies"("id") ON DELETE SET NULL,
		"series_id" text REFERENCES "series"("id") ON DELETE SET NULL,
		"in_library" integer DEFAULT false,
		"was_auto_added" integer DEFAULT false,
		"auto_added_at" text,
		"position" integer NOT NULL,
		"is_excluded" integer DEFAULT false,
		"excluded_at" text,
		"first_seen_at" text,
		"last_seen_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "smart_list_refresh_history" (
		"id" text PRIMARY KEY NOT NULL,
		"smart_list_id" text NOT NULL REFERENCES "smart_lists"("id") ON DELETE CASCADE,
		"refresh_type" text NOT NULL CHECK ("refresh_type" IN ('automatic', 'manual')),
		"status" text NOT NULL CHECK ("status" IN ('running', 'success', 'partial', 'failed')),
		"items_found" integer DEFAULT 0,
		"items_new" integer DEFAULT 0,
		"items_removed" integer DEFAULT 0,
		"items_auto_added" integer DEFAULT 0,
		"items_failed" integer DEFAULT 0,
		"albums_auto_added" integer DEFAULT 0,
		"tracks_auto_added" integer DEFAULT 0,
		"failure_details" text,
		"started_at" text,
		"completed_at" text,
		"duration_ms" integer,
		"error_message" text
	)`,

	// Streaming cache
	`CREATE TABLE IF NOT EXISTS "stream_extraction_cache" (
		"id" text PRIMARY KEY NOT NULL,
		"tmdb_id" integer NOT NULL,
		"media_type" text NOT NULL CHECK ("media_type" IN ('movie', 'tv', 'music')),
		"season_number" integer,
		"episode_number" integer,
		"extraction_result" text,
		"provider" text,
		"cached_at" text,
		"expires_at" text NOT NULL,
		"hit_count" integer DEFAULT 0,
		"last_access_at" text
	)`,

	// NZB Streaming tables
	`CREATE TABLE IF NOT EXISTS "nntp_servers" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"host" text NOT NULL,
		"port" integer NOT NULL DEFAULT 563,
		"use_ssl" integer DEFAULT true,
		"allow_invalid_certs" integer NOT NULL DEFAULT false,
		"username" text,
		"password" text,
		"max_connections" integer DEFAULT 10,
		"priority" integer DEFAULT 1,
		"enabled" integer DEFAULT true,
		"download_client_id" text REFERENCES "download_clients"("id") ON DELETE SET NULL,
		"auto_fetched" integer DEFAULT false,
		"last_tested_at" text,
		"test_result" text,
		"test_error" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "nzb_stream_mounts" (
		"id" text PRIMARY KEY NOT NULL,
		"nzb_hash" text NOT NULL UNIQUE,
		"title" text NOT NULL,
		"indexer_id" text REFERENCES "indexers"("id") ON DELETE SET NULL,
		"release_guid" text,
		"download_url" text,
		"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
		"series_id" text REFERENCES "series"("id") ON DELETE CASCADE,
		"season_number" integer,
		"episode_ids" text,
		"file_count" integer NOT NULL,
		"total_size" integer NOT NULL,
		"media_files" text NOT NULL,
		"rar_info" text,
		"password" text,
		"status" text DEFAULT 'pending' NOT NULL CHECK ("status" IN ('pending', 'parsing', 'ready', 'requires_extraction', 'downloading', 'extracting', 'error', 'expired')),
		"error_message" text,
		"streamability" text,
		"extracted_file_path" text,
		"extraction_progress" integer,
		"last_accessed_at" text,
		"access_count" integer DEFAULT 0,
		"expires_at" text,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "nzb_segment_cache" (
		"id" text PRIMARY KEY NOT NULL,
		"mount_id" text NOT NULL REFERENCES "nzb_stream_mounts"("id") ON DELETE CASCADE,
		"file_index" integer NOT NULL,
		"segment_index" integer NOT NULL,
		"data" blob NOT NULL,
		"size" integer NOT NULL,
		"created_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "media_browser_servers" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"server_type" text NOT NULL CHECK ("server_type" IN ('jellyfin', 'emby', 'plex')),
		"host" text NOT NULL,
		"api_key" text NOT NULL,
		"enabled" integer DEFAULT 1,
		"on_import" integer DEFAULT 1,
		"on_upgrade" integer DEFAULT 1,
		"on_rename" integer DEFAULT 1,
		"on_delete" integer DEFAULT 1,
		"path_mappings" text,
		"server_name" text,
		"server_version" text,
		"server_id" text,
		"last_tested_at" text,
		"test_result" text,
		"test_error" text,
		"created_at" text,
		"updated_at" text,
		"plex_sign_in" integer NOT NULL DEFAULT 0,
		"jellyfin_sign_in" integer NOT NULL DEFAULT 0,
		"emby_sign_in" integer NOT NULL DEFAULT 0
	)`,

	`CREATE TABLE IF NOT EXISTS "user_media_server_links" (
		"id" text PRIMARY KEY NOT NULL,
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"server_id" text NOT NULL REFERENCES "media_browser_servers"("id") ON DELETE CASCADE,
		"server_user_id" text NOT NULL,
		"server_username" text NOT NULL,
		"linked_at" text,
		"created_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "user_preferences" (
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"key" text NOT NULL,
		"value" text NOT NULL,
		"updated_at" text,
		PRIMARY KEY ("user_id", "key")
	)`,

	`CREATE TABLE IF NOT EXISTS "media_server_synced_items" (
		"id" text PRIMARY KEY NOT NULL,
		"server_id" text NOT NULL REFERENCES "media_browser_servers"("id") ON DELETE CASCADE,
		"server_item_id" text NOT NULL,
		"tmdb_id" integer,
		"tvdb_id" integer,
		"imdb_id" text,
		"title" text NOT NULL,
		"year" integer,
		"artist_name" text,
		"album_name" text,
		"item_type" text NOT NULL,
		"series_name" text,
		"season_number" integer,
		"episode_number" integer,
		"play_count" integer DEFAULT 0,
		"last_played_date" text,
		"played_percentage" real,
		"is_played" integer DEFAULT 0,
		"video_codec" text,
		"video_profile" text,
		"video_bit_depth" integer,
		"width" integer,
		"height" integer,
		"is_hdr" integer DEFAULT 0,
		"hdr_format" text,
		"video_bitrate" integer,
		"audio_codec" text,
		"audio_channels" integer,
		"audio_channel_layout" text,
		"audio_bitrate" integer,
		"audio_languages" text DEFAULT '[]',
		"subtitle_languages" text DEFAULT '[]',
		"audio_languages_raw" text,
		"subtitle_languages_raw" text,
		"container_format" text,
		"file_size" integer,
		"bitrate" integer,
		"duration" integer,
		"last_synced_at" text NOT NULL,
		"created_at" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "media_server_synced_runs" (
		"id" text PRIMARY KEY NOT NULL,
		"server_id" text NOT NULL REFERENCES "media_browser_servers"("id") ON DELETE CASCADE,
		"status" text NOT NULL,
		"items_synced" integer DEFAULT 0,
		"items_added" integer DEFAULT 0,
		"items_updated" integer DEFAULT 0,
		"items_removed" integer DEFAULT 0,
		"error_message" text,
		"started_at" text NOT NULL,
		"completed_at" text,
		"duration" integer,
		"created_at" text
	)`,

	// Live TV - Stalker Portals (for scanning)
	`CREATE TABLE IF NOT EXISTS "stalker_portals" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"url" text NOT NULL UNIQUE,
		"endpoint" text,
		"server_timezone" text,
		"last_scanned_at" text,
		"last_scan_results" text,
		"enabled" integer DEFAULT 1,
		"created_at" text,
		"updated_at" text
	)`,

	// Live TV - Stalker Portal Accounts
	`CREATE TABLE IF NOT EXISTS "stalker_accounts" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"portal_url" text NOT NULL,
		"mac_address" text NOT NULL,
		"enabled" integer DEFAULT 1,
		"portal_id" text REFERENCES "stalker_portals"("id") ON DELETE SET NULL,
		"discovered_from_scan" integer DEFAULT 0,
		"serial_number" text,
		"device_id" text,
		"device_id2" text,
		"model" text DEFAULT 'MAG254',
		"timezone" text DEFAULT 'Europe/London',
		"token" text,
		"username" text,
		"password" text,
		"playback_limit" integer,
		"channel_count" integer,
		"category_count" integer,
		"expires_at" text,
		"server_timezone" text,
		"last_tested_at" text,
		"last_test_success" integer,
		"last_test_error" text,
		"last_sync_at" text,
		"last_sync_error" text,
		"sync_status" text DEFAULT 'never',
		"created_at" text,
		"updated_at" text
	)`,

	// Live TV - Portal Scan Results (pending approval)
	`CREATE TABLE IF NOT EXISTS "portal_scan_results" (
		"id" text PRIMARY KEY NOT NULL,
		"portal_id" text NOT NULL REFERENCES "stalker_portals"("id") ON DELETE CASCADE,
		"mac_address" text NOT NULL,
		"status" text NOT NULL DEFAULT 'pending',
		"channel_count" integer,
		"category_count" integer,
		"expires_at" text,
		"account_status" text,
		"playback_limit" integer,
		"server_timezone" text,
		"raw_profile" text,
		"discovered_at" text NOT NULL,
		"processed_at" text
	)`,

	// Live TV - Portal Scan History
	`CREATE TABLE IF NOT EXISTS "portal_scan_history" (
		"id" text PRIMARY KEY NOT NULL,
		"portal_id" text NOT NULL REFERENCES "stalker_portals"("id") ON DELETE CASCADE,
		"worker_id" text,
		"scan_type" text NOT NULL,
		"mac_prefix" text,
		"mac_range_start" text,
		"mac_range_end" text,
		"macs_to_test" integer,
		"macs_tested" integer DEFAULT 0,
		"macs_found" integer DEFAULT 0,
		"status" text NOT NULL DEFAULT 'running',
		"error" text,
		"started_at" text NOT NULL,
		"completed_at" text
	)`,

	// Live TV - Stalker Portal Categories (cached from portal)
	`CREATE TABLE IF NOT EXISTS "stalker_categories" (
		"id" text PRIMARY KEY NOT NULL,
		"account_id" text NOT NULL REFERENCES "stalker_accounts"("id") ON DELETE CASCADE,
		"stalker_id" text NOT NULL,
		"title" text NOT NULL,
		"alias" text,
		"censored" integer DEFAULT 0,
		"channel_count" integer DEFAULT 0,
		"created_at" text,
		"updated_at" text
	)`,

	// Live TV - Stalker Portal Channels (cached from portal)
	`CREATE TABLE IF NOT EXISTS "stalker_channels" (
		"id" text PRIMARY KEY NOT NULL,
		"account_id" text NOT NULL REFERENCES "stalker_accounts"("id") ON DELETE CASCADE,
		"stalker_id" text NOT NULL,
		"name" text NOT NULL,
		"number" text,
		"logo" text,
		"category_id" text REFERENCES "stalker_categories"("id") ON DELETE SET NULL,
		"stalker_genre_id" text,
		"cmd" text NOT NULL,
		"tv_archive" integer DEFAULT 0,
		"archive_duration" integer DEFAULT 0,
		"created_at" text,
		"updated_at" text
	)`,

	// Live TV - User Channel Categories
	`CREATE TABLE IF NOT EXISTS "channel_categories" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"position" integer NOT NULL,
		"color" text,
		"icon" text,
		"created_at" text,
		"updated_at" text
	)`,

	// Live TV - User Channel Lineup (legacy v1 - FKs removed to allow creation before referenced tables exist)
	`CREATE TABLE IF NOT EXISTS "channel_lineup_items" (
		"id" text PRIMARY KEY NOT NULL,
		"account_id" text NOT NULL,
		"channel_id" text NOT NULL,
		"position" integer NOT NULL,
		"channel_number" integer,
		"custom_name" text,
		"custom_logo" text,
		"epg_id" text,
		"epg_source_channel_id" text,
		"category_id" text,
		"added_at" text,
		"updated_at" text
	)`,

	// Live TV - EPG Programs
	`CREATE TABLE IF NOT EXISTS "epg_programs" (
		"id" text PRIMARY KEY NOT NULL,
		"channel_id" text NOT NULL REFERENCES "stalker_channels"("id") ON DELETE CASCADE,
		"stalker_channel_id" text NOT NULL,
		"account_id" text NOT NULL REFERENCES "stalker_accounts"("id") ON DELETE CASCADE,
		"title" text NOT NULL,
		"description" text,
		"category" text,
		"title_i18n" text,
		"description_i18n" text,
		"category_i18n" text,
		"dvr_metadata" text,
		"director" text,
		"actor" text,
		"start_time" text NOT NULL,
		"end_time" text NOT NULL,
		"duration" integer NOT NULL,
		"has_archive" integer DEFAULT 0,
		"cached_at" text,
		"updated_at" text
	)`,

	// Live TV - Channel Lineup Backups (legacy v1 - FKs removed to allow creation before referenced tables exist)
	`CREATE TABLE IF NOT EXISTS "channel_lineup_backups" (
		"id" text PRIMARY KEY NOT NULL,
		"lineup_item_id" text NOT NULL,
		"account_id" text NOT NULL,
		"channel_id" text NOT NULL,
		"priority" integer NOT NULL,
		"created_at" text,
		"updated_at" text
	)`,

	// Blocked Keywords
	`CREATE TABLE IF NOT EXISTS "blocked_keywords" (
		"id" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
		"keyword_id" integer NOT NULL UNIQUE,
		"name" text NOT NULL,
		"created_at" text NOT NULL
	)`,

	// Storage Items - unified directory of media items across libraries and root folders
	`CREATE TABLE IF NOT EXISTS "storage_items" (
		"id" text PRIMARY KEY NOT NULL,
		"item_type" text NOT NULL,
		"tmdb_id" integer,
		"tvdb_id" integer,
		"imdb_id" text,
		"title" text NOT NULL,
		"year" integer,
		"series_name" text,
		"season_number" integer,
		"episode_number" integer,
		"movie_file_id" text,
		"episode_file_id" text,
		"root_folder_id" text,
		"library_id" text,
		"source_system" text NOT NULL,
		"match_confidence" text NOT NULL,
		"first_seen_at" text NOT NULL,
		"last_reconciled_at" text
	)`,

	// Storage Item Server Links - sidecar for multi-server fan-out
	`CREATE TABLE IF NOT EXISTS "storage_item_server_links" (
		"storage_item_id" text NOT NULL,
		"server_id" text NOT NULL,
		"synced_item_id" text NOT NULL,
		"last_seen_at" text NOT NULL,
		PRIMARY KEY ("storage_item_id", "server_id")
	)`,

	// Storage Insights - cached dismissible findings (orphaned media, dupes, etc.)
	`CREATE TABLE IF NOT EXISTS "storage_insights" (
		"id" text PRIMARY KEY NOT NULL,
		"insight_type" text NOT NULL,
		"severity" text NOT NULL,
		"scope" text NOT NULL,
		"scope_id" text,
		"title" text NOT NULL,
		"summary" text,
		"details_json" text,
		"reclaimable_bytes" integer,
		"item_count" integer NOT NULL DEFAULT 0,
		"first_detected_at" text NOT NULL,
		"last_detected_at" text NOT NULL,
		"dismissed_at" text,
		"dismissed_by" text
	)`,

	`CREATE TABLE IF NOT EXISTS "rename_history" (
		"id" text PRIMARY KEY NOT NULL,
		"file_id" text NOT NULL,
		"media_type" text NOT NULL,
		"old_path" text NOT NULL,
		"new_path" text NOT NULL,
		"success" integer NOT NULL DEFAULT 0,
		"error" text,
		"operation" text NOT NULL DEFAULT 'rename',
		"created_at" text NOT NULL
	)`,

	// =========================================================================
	// Diagnostic Report Tables
	// =========================================================================

	`CREATE TABLE IF NOT EXISTS "rejected_releases" (
		"id" text PRIMARY KEY NOT NULL,
		"correlation_id" text,
		"release_title" text NOT NULL,
		"indexer_name" text,
		"protocol" text,
		"tmdb_id" integer,
		"media_type" text,
		"media_title" text,
		"rejection_reasons" text,
		"quality_profile_name" text,
		"release_size" integer,
		"release_group" text,
		"rejected_at" text NOT NULL,
		"status" text NOT NULL DEFAULT 'rejected'
	)`,

	`CREATE TABLE IF NOT EXISTS "import_failures" (
		"id" text PRIMARY KEY NOT NULL,
		"correlation_id" text,
		"release_title" text NOT NULL,
		"source_path" text,
		"destination_path" text,
		"failure_stage" text NOT NULL,
		"reason" text NOT NULL,
		"reason_detail" text,
		"dangerous_files" text,
		"attempt_count" integer NOT NULL DEFAULT 1,
		"download_client_id" text,
		"failed_at" text NOT NULL,
		"status" text NOT NULL DEFAULT 'failed',
		"resolved_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "renaming_failures" (
		"id" text PRIMARY KEY NOT NULL,
		"correlation_id" text,
		"file_id" text NOT NULL,
		"file_type" text NOT NULL,
		"source_path" text NOT NULL,
		"intended_path" text NOT NULL,
		"naming_template" text,
		"reason" text NOT NULL,
		"reason_detail" text,
		"failed_at" text NOT NULL,
		"status" text NOT NULL DEFAULT 'failed',
		"resolved_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "metadata_conflicts" (
		"id" text PRIMARY KEY NOT NULL,
		"correlation_id" text,
		"tmdb_id" integer NOT NULL,
		"media_type" text NOT NULL,
		"media_title" text,
		"conflict_type" text NOT NULL,
		"providers_checked" text,
		"provider_results" text,
		"detected_at" text NOT NULL,
		"status" text NOT NULL DEFAULT 'unresolved',
		"resolved_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "requests" (
		"id" text PRIMARY KEY NOT NULL,
		"media_type" text NOT NULL,
		"tmdb_id" integer,
		"title" text NOT NULL,
		"poster_path" text,
		"cover_url" text,
		"year" integer,
		"mbid" text,
		"artist_name" text,
		"primary_type" text,
		"deezer_album_id" text,
		"album_id" text REFERENCES "albums"("id") ON DELETE SET NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE SET NULL,
		"series_id" text REFERENCES "series"("id") ON DELETE SET NULL,
		"status" text NOT NULL DEFAULT 'pending',
		"seasons" text,
		"episodes" text,
		"episode_count_snapshot" text,
		"requested_by" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"acting_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
		"decided_by" text REFERENCES "user"("id") ON DELETE SET NULL,
		"auto_approved" integer NOT NULL DEFAULT 0,
		"decline_reason" text,
		"failure_reason" text,
		"ignore_quota" integer NOT NULL DEFAULT 0,
		"scoring_profile_id" text,
		"desired_resolution" text,
		"max_resolution" text,
		"stream_now" integer NOT NULL DEFAULT 0,
		"expires_at" text,
		"decided_at" text,
		"fulfilled_at" text,
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "user_hidden_libraries" (
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"library_id" text NOT NULL REFERENCES "libraries"("id") ON DELETE CASCADE,
		PRIMARY KEY ("user_id", "library_id")
	)`,

	`CREATE TABLE IF NOT EXISTS "user_request_settings" (
		"user_id" text PRIMARY KEY NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"requests_disabled" integer NOT NULL DEFAULT 0,
		"auto_approve" integer,
		"movie_quota_limit" integer,
		"movie_quota_days" integer,
		"tv_quota_limit" integer,
		"tv_quota_days" integer,
		"music_quota_limit" integer,
		"music_quota_days" integer,
		"selectable_scoring_profile_ids" text,
		"selectable_resolutions" text,
		"max_resolution" text,
		"updated_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "request_notifications" (
		"id" text PRIMARY KEY NOT NULL,
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"request_id" text REFERENCES "requests"("id") ON DELETE CASCADE,
		"event" text NOT NULL,
		"payload" text NOT NULL,
		"read_at" text,
		"created_at" text NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "livetv_recording_rules" (
		"id" text PRIMARY KEY NOT NULL,
		"lineup_item_id" text NOT NULL REFERENCES "channel_lineup_items"("id") ON DELETE CASCADE,
		"title" text NOT NULL,
		"created_at" text NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "livetv_recordings" (
		"id" text PRIMARY KEY NOT NULL,
		"lineup_item_id" text REFERENCES "channel_lineup_items"("id") ON DELETE SET NULL,
		"rule_id" text REFERENCES "livetv_recording_rules"("id") ON DELETE SET NULL,
		"program_id" text,
		"channel_name" text NOT NULL,
		"title" text NOT NULL,
		"episode" text,
		"episode_title" text,
		"description" text,
		"start_time" text NOT NULL,
		"end_time" text NOT NULL,
		"status" text NOT NULL DEFAULT 'scheduled',
		"file_path" text,
		"size" integer NOT NULL DEFAULT 0,
		"cuts" integer NOT NULL DEFAULT 0,
		"error" text,
		"created_at" text NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "cleanup_rules" (
		"id" text PRIMARY KEY NOT NULL,
		"name" text NOT NULL,
		"enabled" integer NOT NULL DEFAULT 0,
		"scope" text NOT NULL,
		"condition" text NOT NULL,
		"days" integer NOT NULL,
		"grace_days" integer NOT NULL DEFAULT 7,
		"action" text NOT NULL DEFAULT 'files',
		"library_id" text REFERENCES "libraries"("id") ON DELETE CASCADE,
		"created_at" text NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "cleanup_items" (
		"id" text PRIMARY KEY NOT NULL,
		"rule_id" text REFERENCES "cleanup_rules"("id") ON DELETE SET NULL,
		"kind" text NOT NULL,
		"target_id" text NOT NULL,
		"media_id" text NOT NULL,
		"title" text NOT NULL,
		"size" integer NOT NULL DEFAULT 0,
		"due_at" text NOT NULL,
		"deleted_at" text,
		"created_at" text NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "cleanup_keeps" (
		"kind" text NOT NULL,
		"media_id" text NOT NULL,
		"created_at" text NOT NULL,
		PRIMARY KEY ("kind", "media_id")
	)`,
	`CREATE TABLE IF NOT EXISTS "watchlist_accounts" (
		"id" text PRIMARY KEY NOT NULL,
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"provider" text NOT NULL,
		"username" text,
		"access_token" text NOT NULL,
		"refresh_token" text,
		"token_expires_at" text,
		"enabled" integer NOT NULL DEFAULT 1,
		"request_movies" integer NOT NULL DEFAULT 1,
		"request_series" integer NOT NULL DEFAULT 1,
		"last_synced_at" text,
		"last_issue" text,
		"created_at" text NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "watchlist_items" (
		"account_id" text NOT NULL REFERENCES "watchlist_accounts"("id") ON DELETE CASCADE,
		"external_key" text NOT NULL,
		"title" text NOT NULL,
		"outcome" text NOT NULL,
		"handled_at" text NOT NULL,
		PRIMARY KEY ("account_id", "external_key")
	)`,
	`CREATE TABLE IF NOT EXISTS "media_reports" (
		"id" text PRIMARY KEY NOT NULL,
		"movie_id" text REFERENCES "movies"("id") ON DELETE CASCADE,
		"series_id" text REFERENCES "series"("id") ON DELETE CASCADE,
		"album_id" text REFERENCES "albums"("id") ON DELETE CASCADE,
		"season_number" integer,
		"episode_number" integer,
		"kind" text NOT NULL,
		"message" text,
		"status" text NOT NULL DEFAULT 'open',
		"answer" text,
		"reported_by" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"closed_by" text REFERENCES "user"("id") ON DELETE SET NULL,
		"created_at" text NOT NULL,
		"closed_at" text
	)`,
	`CREATE TABLE IF NOT EXISTS "notification_connections" (
		"id" text PRIMARY KEY NOT NULL,
		"user_id" text REFERENCES "user"("id") ON DELETE CASCADE,
		"name" text NOT NULL,
		"provider" text NOT NULL,
		"enabled" integer NOT NULL DEFAULT 1,
		"events" text NOT NULL,
		"config" text NOT NULL,
		"consecutive_failures" integer NOT NULL DEFAULT 0,
		"disabled_until" text,
		"last_success_at" text,
		"last_attempt_at" text,
		"last_error" text,
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "notification_deliveries" (
		"id" text PRIMARY KEY NOT NULL,
		"connection_id" text NOT NULL REFERENCES "notification_connections"("id") ON DELETE CASCADE,
		"event" text NOT NULL,
		"ok" integer NOT NULL,
		"status_code" integer,
		"error" text,
		"duration_ms" integer,
		"message" text,
		"created_at" text NOT NULL
	)`,

	// --- Music library (schema v180) -------------------------------------
	// Additive: nothing else references these tables yet, and no existing
	// table is rebuilt. `media_items` is the shared identity row the music
	// kinds hang off so cross-cutting tables stop growing a nullable FK pair
	// per kind (docs: skill cinephage, references/media-kinds.md).
	`CREATE TABLE IF NOT EXISTS "media_items" (
		"id" text PRIMARY KEY NOT NULL,
		"kind" text NOT NULL,
		"title" text NOT NULL,
		"sort_title" text,
		"year" integer,
		"path" text,
		"library_id" text REFERENCES "libraries"("id") ON DELETE SET NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"monitored" integer DEFAULT true,
		"provider_refs" text,
		"added" text,
		"updated_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "artists" (
		"id" text PRIMARY KEY NOT NULL,
		"mbid" text,
		"name" text NOT NULL,
		"sort_name" text,
		"disambiguation" text,
		"artist_type" text,
		"country" text,
		"genres" text,
		"overview" text,
		"image_path" text,
		"monitored" integer DEFAULT true,
		"library_id" text REFERENCES "libraries"("id") ON DELETE SET NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"quality_profile_id" text,
		"added" text,
		"refreshed_at" text,
		"link_state" text
	)`,

	`CREATE TABLE IF NOT EXISTS "albums" (
		"id" text PRIMARY KEY NOT NULL,
		"media_item_id" text NOT NULL REFERENCES "media_items"("id") ON DELETE CASCADE,
		"artist_id" text NOT NULL REFERENCES "artists"("id") ON DELETE CASCADE,
		"mbid" text,
		"release_mbid" text,
		"title" text NOT NULL,
		"sort_title" text,
		"year" integer,
		"release_date" text,
		"primary_type" text,
		"secondary_types" text,
		"status" text,
		"label_name" text,
		"catalog_number" text,
		"barcode" text,
		"country" text,
		"media_count" integer,
		"track_count" integer,
		"duration" integer,
		"cover_path" text,
		"genres" text,
		"path" text,
		"library_id" text REFERENCES "libraries"("id") ON DELETE SET NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE SET NULL,
		"monitored" integer DEFAULT true,
		"has_file" integer DEFAULT false,
		"stream_source" text,
		"quality_profile_id" text,
		"added" text,
		"refreshed_at" text,
		"last_searched_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "tracks" (
		"id" text PRIMARY KEY NOT NULL,
		"album_id" text NOT NULL REFERENCES "albums"("id") ON DELETE CASCADE,
		"recording_mbid" text,
		"title" text NOT NULL,
		"artist_credit" text,
		"disc_number" integer DEFAULT 1,
		"track_number" integer,
		"position" integer,
		"duration" integer,
		"explicit" integer DEFAULT false,
		"has_file" integer DEFAULT false,
		"monitored" integer NOT NULL DEFAULT 1,
		"stream_video_id" text,
		"stream_miss_at" integer,
		"added" text
	)`,

	`CREATE TABLE IF NOT EXISTS "track_files" (
		"id" text PRIMARY KEY NOT NULL,
		"album_id" text NOT NULL REFERENCES "albums"("id") ON DELETE CASCADE,
		"track_id" text REFERENCES "tracks"("id") ON DELETE SET NULL,
		"relative_path" text NOT NULL,
		"size_bytes" integer,
		"format" text,
		"bitrate_kbps" integer,
		"bit_depth" integer,
		"sample_rate_hz" integer,
		"channels" integer,
		"duration" integer,
		"added" text,
		"integrated_lufs" real,
		"true_peak_dbfs" real,
		"loudness_range_lu" real,
		"analyzed_at" integer
	)`,

	`CREATE TABLE IF NOT EXISTS "music_import_jobs" (
		"id" text PRIMARY KEY NOT NULL,
		"url" text NOT NULL,
		"recipe" text NOT NULL,
		"phase" text NOT NULL,
		"progress" text NOT NULL,
		"summary" text,
		"meta" text,
		"result" text,
		"error" text,
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL
	)`,

	`CREATE INDEX IF NOT EXISTS "idx_music_import_jobs_created" ON "music_import_jobs" ("created_at")`,

	`CREATE TABLE IF NOT EXISTS "music_lookup_cache" (
		"key" text PRIMARY KEY NOT NULL,
		"payload" text NOT NULL,
		"fetched_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "music_scan_issues" (
		"id" text PRIMARY KEY NOT NULL,
		"root_folder_id" text REFERENCES "root_folders"("id") ON DELETE CASCADE,
		"folder" text NOT NULL UNIQUE,
		"album_title" text,
		"artist_name" text,
		"reason" text NOT NULL,
		"status" text NOT NULL DEFAULT 'pending',
		"first_seen_at" text NOT NULL,
		"last_seen_at" text NOT NULL,
		"resolved_at" text
	)`,

	`CREATE TABLE IF NOT EXISTS "track_stream_cache" (
		"track_id" text PRIMARY KEY NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
		"url" text NOT NULL,
		"content_type" text NOT NULL,
		"expires_at" integer NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "playback_progress" (
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"kind" text NOT NULL,
		"file_id" text NOT NULL,
		"position_ms" integer NOT NULL DEFAULT 0,
		"duration_ms" integer NOT NULL DEFAULT 0,
		"completed" integer NOT NULL DEFAULT 0,
		"client_session_id" text,
		"report_seq" integer NOT NULL DEFAULT 0,
		"updated_at" text NOT NULL,
		"created_at" text NOT NULL,
		PRIMARY KEY ("user_id", "kind", "file_id")
	)`,

	`CREATE TABLE IF NOT EXISTS "media_segments" (
		"id" text PRIMARY KEY NOT NULL,
		"kind" text NOT NULL,
		"file_id" text NOT NULL,
		"type" text NOT NULL,
		"start_sec" real NOT NULL,
		"end_sec" real NOT NULL,
		"source" text NOT NULL DEFAULT 'chapters',
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "music_catalog_artists" (
		"mbid" text PRIMARY KEY NOT NULL,
		"payload" blob NOT NULL,
		"fetched_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "music_catalog_albums" (
		"release_group_mbid" text PRIMARY KEY NOT NULL,
		"artist_mbid" text NOT NULL,
		"payload" blob NOT NULL,
		"fetched_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "music_lyrics" (
		"track_id" text PRIMARY KEY NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
		"source" text NOT NULL,
		"plain" text,
		"synced" text,
		"instrumental" integer NOT NULL DEFAULT 0,
		"fetched_at" integer NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "music_play_state" (
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"track_id" text NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
		"position_ms" integer NOT NULL DEFAULT 0,
		"duration_ms" integer NOT NULL DEFAULT 0,
		"completed" integer NOT NULL DEFAULT 0,
		"play_count" integer NOT NULL DEFAULT 0,
		"first_played_at" text,
		"last_played_at" text NOT NULL,
		"client_session_id" text,
		"report_seq" integer NOT NULL DEFAULT 0,
		PRIMARY KEY ("user_id", "track_id")
	)`,

	`CREATE TABLE IF NOT EXISTS "media_likes" (
		"id" text PRIMARY KEY NOT NULL,
		"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"media_kind" text NOT NULL,
		"media_id" text NOT NULL,
		"created_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "music_playlists" (
		"id" text PRIMARY KEY NOT NULL,
		"owner_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
		"name" text NOT NULL,
		"description" text,
		"rule_json" text,
		"refresh_cadence" text,
		"last_refreshed_at" integer,
		"next_refresh_at" integer,
		"visibility" text NOT NULL DEFAULT 'private' CHECK ("visibility" IN ('private', 'household', 'public_link')),
		"cover_album_id" text,
		"created_at" text NOT NULL,
		"updated_at" text NOT NULL
	)`,

	`CREATE TABLE IF NOT EXISTS "music_playlist_items" (
		"playlist_id" text NOT NULL REFERENCES "music_playlists"("id") ON DELETE CASCADE,
		"position" integer NOT NULL,
		"track_id" text NOT NULL REFERENCES "tracks"("id") ON DELETE CASCADE,
		"added_by" text,
		"added_at" text NOT NULL,
		"locked" integer NOT NULL DEFAULT 0,
		"explanation" text,
		"source" text,
		PRIMARY KEY ("playlist_id", "position")
	)`
];

/**
 * Index definitions for performance
 */
const INDEX_DEFINITIONS: string[] = [
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_release_events_natural_key"
		ON "release_events" ("media_type", "media_id", "kind", "region", "release_date", "source_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_release_events_media" ON "release_events" ("media_type", "media_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_release_events_date" ON "release_events" ("release_date")`,
	`CREATE INDEX IF NOT EXISTS "idx_release_events_kind_date" ON "release_events" ("kind", "release_date")`,
	`CREATE INDEX IF NOT EXISTS "idx_notification_deliveries_connection"
		ON "notification_deliveries" ("connection_id", "created_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_notification_deliveries_created" ON "notification_deliveries" ("created_at")`,

	// Music library (schema v180)
	`CREATE INDEX IF NOT EXISTS "idx_media_items_kind" ON "media_items" ("kind")`,
	`CREATE INDEX IF NOT EXISTS "idx_media_items_library" ON "media_items" ("library_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_media_items_monitored" ON "media_items" ("monitored")`,
	`CREATE INDEX IF NOT EXISTS "idx_download_queue_media_item" ON "download_queue" ("media_item_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_artists_mbid" ON "artists" ("mbid")`,
	`CREATE INDEX IF NOT EXISTS "idx_artists_library" ON "artists" ("library_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_artists_monitored" ON "artists" ("monitored")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_albums_media_item" ON "albums" ("media_item_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_albums_mbid_artist" ON "albums" ("mbid", "artist_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_albums_artist" ON "albums" ("artist_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_albums_library" ON "albums" ("library_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_albums_root_folder" ON "albums" ("root_folder_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_albums_monitored_hasfile" ON "albums" ("monitored", "has_file")`,
	`CREATE INDEX IF NOT EXISTS "idx_albums_monitored_release_date" ON "albums" ("monitored", "release_date")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_tracks_album_disc_track"
		ON "tracks" ("album_id", "disc_number", "track_number")`,
	`CREATE INDEX IF NOT EXISTS "idx_tracks_album" ON "tracks" ("album_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_tracks_recording" ON "tracks" ("recording_mbid")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_track_files_album_path" ON "track_files" ("album_id", "relative_path")`,
	`CREATE INDEX IF NOT EXISTS "idx_track_files_album" ON "track_files" ("album_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_track_files_track" ON "track_files" ("track_id")`,

	`CREATE INDEX IF NOT EXISTS "idx_indexers_definition" ON "indexers" ("definition_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_indexers_enabled" ON "indexers" ("enabled")`,
	`CREATE INDEX IF NOT EXISTS "idx_indexer_status_health" ON "indexer_status" ("health", "is_disabled")`,
	`CREATE INDEX IF NOT EXISTS "idx_libraries_media_type" ON "libraries" ("media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_libraries_media_sub_type" ON "libraries" ("media_sub_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_libraries_sort_order" ON "libraries" ("sort_order")`,
	`CREATE INDEX IF NOT EXISTS "idx_library_root_folders_library" ON "library_root_folders" ("library_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_library_root_folders_root_folder" ON "library_root_folders" ("root_folder_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_movies_monitored_hasfile" ON "movies" ("monitored", "has_file")`,
	`CREATE INDEX IF NOT EXISTS "idx_movies_release_date" ON "movies" ("release_date")`,
	`CREATE INDEX IF NOT EXISTS "idx_movies_download_release_date" ON "movies" ("download_release_date")`,
	`CREATE INDEX IF NOT EXISTS "idx_movies_library_id" ON "movies" ("library_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_movies_root_folder" ON "movies" ("root_folder_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_movie_files_unique_path" ON "movie_files" ("movie_id", "relative_path")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_episode_files_unique_path" ON "episode_files" ("series_id", "relative_path")`,
	`CREATE INDEX IF NOT EXISTS "idx_series_monitored" ON "series" ("monitored")`,
	`CREATE INDEX IF NOT EXISTS "idx_series_first_air_date" ON "series" ("first_air_date")`,
	`CREATE INDEX IF NOT EXISTS "idx_series_library_id" ON "series" ("library_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_series_root_folder" ON "series" ("root_folder_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_episodes_series_season" ON "episodes" ("series_id", "season_number")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_seasons_unique_number" ON "seasons" ("series_id", "season_number")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_episodes_unique_number" ON "episodes" ("series_id", "season_number", "episode_number")`,
	`CREATE INDEX IF NOT EXISTS "idx_episodes_monitored_hasfile" ON "episodes" ("monitored", "has_file")`,
	`CREATE INDEX IF NOT EXISTS "idx_episodes_airdate" ON "episodes" ("air_date")`,
	`CREATE INDEX IF NOT EXISTS "idx_unmatched_root_folder" ON "unmatched_files" ("root_folder_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_unmatched_media_discovered" ON "unmatched_files" ("media_type", "discovered_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_scan_history_root_status_started" ON "library_scan_history" ("root_folder_id", "status", "started_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_library_jobs_status_created" ON "library_jobs" ("status", "created_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_library_jobs_type_status" ON "library_jobs" ("type", "status")`,
	`CREATE INDEX IF NOT EXISTS "idx_library_jobs_root_status" ON "library_jobs" ("root_folder_id", "status")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_library_jobs_active_dedupe" ON "library_jobs" ("dedupe_key") WHERE "dedupe_key" IS NOT NULL AND "status" IN ('queued','running')`,
	`CREATE INDEX IF NOT EXISTS "idx_library_job_items_job_status" ON "library_job_items" ("job_id", "status")`,
	`CREATE INDEX IF NOT EXISTS "idx_library_job_items_path" ON "library_job_items" ("path")`,
	`CREATE INDEX IF NOT EXISTS "idx_download_queue_status" ON "download_queue" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_download_queue_info_hash" ON "download_queue" ("info_hash")`,
	`CREATE INDEX IF NOT EXISTS "idx_download_queue_movie" ON "download_queue" ("movie_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_download_queue_series" ON "download_queue" ("series_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_download_queue_tombstones_client" ON "download_queue_tombstones" ("download_client_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_download_queue_tombstones_suppressed_until" ON "download_queue_tombstones" ("suppressed_until")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_download_queue_tombstones_unique" ON "download_queue_tombstones" ("download_client_id", "protocol", "remote_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_acq_intents_status" ON "acquisition_intents" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_acq_intents_queue" ON "acquisition_intents" ("queue_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_acq_intents_movie" ON "acquisition_intents" ("movie_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_acq_intents_series" ON "acquisition_intents" ("series_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_acq_intents_active_identity" ON "acquisition_intents" ("identity_value") WHERE "identity_value" IS NOT NULL AND "status" = 'active'`,
	`CREATE INDEX IF NOT EXISTS "idx_acq_reservations_intent" ON "acquisition_reservations" ("intent_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_acq_reservations_active_target" ON "acquisition_reservations" ("target_key") WHERE "released_at" IS NULL`,
	`CREATE INDEX IF NOT EXISTS "idx_import_operations_status" ON "import_operations" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_import_operations_queue" ON "import_operations" ("queue_id")`,
	// NOTE: idx_movie_files_movie_path_unique is created ONLY by migration
	// v150 (dedupe first). Creating it here would fail on legacy DBs with
	// duplicate rows, because INDEX_DEFINITIONS run before migrations.
	`CREATE INDEX IF NOT EXISTS "idx_blocklist_movie" ON "blocklist" ("movie_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_blocklist_album" ON "blocklist" ("album_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_music_scan_issues_status" ON "music_scan_issues" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_blocklist_series" ON "blocklist" ("series_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_blocklist_infohash" ON "blocklist" ("info_hash")`,
	`CREATE INDEX IF NOT EXISTS "idx_cinephage_api_modules_enabled" ON "cinephage_api_modules" ("enabled")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_blocked_media_unique" ON "blocked_media" ("tmdb_id", "media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_monitoring_history_task_history" ON "monitoring_history" ("task_history_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_monitoring_history_movie" ON "monitoring_history" ("movie_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_monitoring_history_series" ON "monitoring_history" ("series_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_monitoring_history_episode" ON "monitoring_history" ("episode_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_monitoring_history_media_item" ON "monitoring_history" ("media_item_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_subtitles_movie" ON "subtitles" ("movie_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_subtitles_episode" ON "subtitles" ("episode_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_subtitles_movie_file" ON "subtitles" ("movie_file_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_subtitles_unique_identity" ON "subtitles" (ifnull("movie_id", ''), ifnull("episode_id", ''), "language", "is_forced", "is_hearing_impaired", "relative_path")`,
	`CREATE INDEX IF NOT EXISTS "idx_subtitle_search_state_owner" ON "subtitle_search_state" ("owner_type", "owner_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_lists_enabled" ON "smart_lists" ("enabled")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_lists_user" ON "smart_lists" ("user_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_lists_next_refresh" ON "smart_lists" ("next_refresh_time")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_lists_media_type" ON "smart_lists" ("media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_items_list" ON "smart_list_items" ("smart_list_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_items_tmdb" ON "smart_list_items" ("tmdb_id", "media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_items_in_library" ON "smart_list_items" ("in_library")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_items_position" ON "smart_list_items" ("smart_list_id", "position")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_items_mbid" ON "smart_list_items" ("mbid", "media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_items_album" ON "smart_list_items" ("album_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_smart_list_items_list_mbid" ON "smart_list_items" ("smart_list_id", "mbid") WHERE "mbid" IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_refresh_history_list" ON "smart_list_refresh_history" ("smart_list_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_smart_list_refresh_history_status" ON "smart_list_refresh_history" ("status")`,
	// Stream extraction cache indexes
	`CREATE INDEX IF NOT EXISTS "idx_stream_cache_tmdb" ON "stream_extraction_cache" ("tmdb_id", "media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_stream_cache_expires" ON "stream_extraction_cache" ("expires_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_stream_cache_hit_count" ON "stream_extraction_cache" ("hit_count")`,
	// NZB streaming indexes
	`CREATE INDEX IF NOT EXISTS "idx_nntp_servers_enabled" ON "nntp_servers" ("enabled")`,
	`CREATE INDEX IF NOT EXISTS "idx_nntp_servers_priority" ON "nntp_servers" ("priority")`,
	`CREATE INDEX IF NOT EXISTS "idx_nntp_servers_download_client" ON "nntp_servers" ("download_client_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_nzb_mounts_status" ON "nzb_stream_mounts" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_nzb_mounts_movie" ON "nzb_stream_mounts" ("movie_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_nzb_mounts_series" ON "nzb_stream_mounts" ("series_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_nzb_mounts_expires" ON "nzb_stream_mounts" ("expires_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_nzb_mounts_hash" ON "nzb_stream_mounts" ("nzb_hash")`,
	// NZB segment cache indexes
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_segment_cache_lookup" ON "nzb_segment_cache" ("mount_id", "file_index", "segment_index")`,
	`CREATE INDEX IF NOT EXISTS "idx_segment_cache_mount" ON "nzb_segment_cache" ("mount_id")`,
	// Stalker Portal indexes
	`CREATE INDEX IF NOT EXISTS "idx_stalker_portals_enabled" ON "stalker_portals" ("enabled")`,
	// Stalker Portal accounts indexes
	`CREATE INDEX IF NOT EXISTS "idx_stalker_accounts_enabled" ON "stalker_accounts" ("enabled")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_stalker_accounts_portal_mac" ON "stalker_accounts" ("portal_url", "mac_address")`,
	// Portal scan results indexes
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_scan_results_portal_mac" ON "portal_scan_results" ("portal_id", "mac_address")`,
	`CREATE INDEX IF NOT EXISTS "idx_scan_results_portal_status" ON "portal_scan_results" ("portal_id", "status")`,
	// Portal scan history indexes
	`CREATE INDEX IF NOT EXISTS "idx_scan_history_portal" ON "portal_scan_history" ("portal_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_scan_history_status" ON "portal_scan_history" ("status")`,
	// Stalker Portal categories indexes
	`CREATE INDEX IF NOT EXISTS "idx_stalker_categories_account" ON "stalker_categories" ("account_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_stalker_categories_unique" ON "stalker_categories" ("account_id", "stalker_id")`,
	// Stalker Portal channels indexes
	`CREATE INDEX IF NOT EXISTS "idx_stalker_channels_account" ON "stalker_channels" ("account_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_stalker_channels_category" ON "stalker_channels" ("category_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_stalker_channels_name" ON "stalker_channels" ("name")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_stalker_channels_unique" ON "stalker_channels" ("account_id", "stalker_id")`,
	// User channel categories indexes
	`CREATE INDEX IF NOT EXISTS "idx_channel_categories_position" ON "channel_categories" ("position")`,
	// User channel lineup indexes
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_lineup_account_channel" ON "channel_lineup_items" ("account_id", "channel_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_lineup_position" ON "channel_lineup_items" ("position")`,
	`CREATE INDEX IF NOT EXISTS "idx_lineup_account" ON "channel_lineup_items" ("account_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_lineup_category" ON "channel_lineup_items" ("category_id")`,
	// EPG programs indexes
	`CREATE INDEX IF NOT EXISTS "idx_epg_programs_channel" ON "epg_programs" ("channel_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_epg_programs_channel_time" ON "epg_programs" ("channel_id", "start_time")`,
	`CREATE INDEX IF NOT EXISTS "idx_epg_programs_account" ON "epg_programs" ("account_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_epg_programs_end" ON "epg_programs" ("end_time")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_epg_programs_unique" ON "epg_programs" ("account_id", "stalker_channel_id", "start_time")`,
	// Channel lineup backups indexes
	`CREATE INDEX IF NOT EXISTS "idx_lineup_backups_item" ON "channel_lineup_backups" ("lineup_item_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_lineup_backups_priority" ON "channel_lineup_backups" ("lineup_item_id", "priority")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_lineup_backups_unique" ON "channel_lineup_backups" ("lineup_item_id", "channel_id")`,
	// Alternate titles indexes for multi-title search
	`CREATE INDEX IF NOT EXISTS "idx_alternate_titles_media" ON "alternate_titles" ("media_type", "media_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_alternate_titles_source" ON "alternate_titles" ("source")`,

	// download_history indexes for activity query performance
	`CREATE INDEX IF NOT EXISTS "idx_download_history_info_hash" ON "download_history" ("info_hash")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_status" ON "download_history" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_movie" ON "download_history" ("movie_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_series" ON "download_history" ("series_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_created_at" ON "download_history" ("created_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_protocol" ON "download_history" ("protocol")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_indexer_name" ON "download_history" ("indexer_name")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_download_client" ON "download_history" ("download_client_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_dh_status_created" ON "download_history" ("status", "created_at")`,
	// Media server synced items indexes
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_synced_items_unique" ON "media_server_synced_items" ("server_id", "server_item_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_synced_items_tmdb_id" ON "media_server_synced_items" ("tmdb_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_synced_items_tvdb_id" ON "media_server_synced_items" ("tvdb_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_synced_items_item_type" ON "media_server_synced_items" ("item_type")`,
	// User media server link indexes
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_user_media_server_links_server_user" ON "user_media_server_links" ("server_id", "server_user_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_user_media_server_links_user_server" ON "user_media_server_links" ("user_id", "server_id")`,
	// User preferences (composite PK covers lookups; no extra index needed)
	// Rename history audit indexes
	`CREATE INDEX IF NOT EXISTS "idx_rename_history_file" ON "rename_history" ("file_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_rename_history_created" ON "rename_history" ("created_at")`,
	// Diagnostic report table indexes
	`CREATE INDEX IF NOT EXISTS "idx_rejected_releases_rejected_at" ON "rejected_releases" ("rejected_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_rejected_releases_tmdb" ON "rejected_releases" ("tmdb_id", "media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_rejected_releases_status" ON "rejected_releases" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_import_failures_failed_at" ON "import_failures" ("failed_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_import_failures_status" ON "import_failures" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_import_failures_stage" ON "import_failures" ("failure_stage")`,
	`CREATE INDEX IF NOT EXISTS "idx_renaming_failures_failed_at" ON "renaming_failures" ("failed_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_renaming_failures_file" ON "renaming_failures" ("file_id", "file_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_renaming_failures_status" ON "renaming_failures" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_metadata_conflicts_tmdb" ON "metadata_conflicts" ("tmdb_id", "media_type")`,
	`CREATE INDEX IF NOT EXISTS "idx_metadata_conflicts_detected_at" ON "metadata_conflicts" ("detected_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_metadata_conflicts_status" ON "metadata_conflicts" ("status")`,
	// Request system indexes
	`CREATE INDEX IF NOT EXISTS "idx_requests_media_status" ON "requests" ("media_type", "tmdb_id", "status")`,
	`CREATE INDEX IF NOT EXISTS "idx_requests_media_mbid" ON "requests" ("media_type", "mbid", "status")`,
	`CREATE INDEX IF NOT EXISTS "idx_requests_album" ON "requests" ("album_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_requests_requester_created" ON "requests" ("requested_by", "created_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_requests_pending" ON "requests" ("status")`,
	`CREATE INDEX IF NOT EXISTS "idx_request_notifications_user_read" ON "request_notifications" ("user_id", "read_at")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_livetv_recordings_airing" ON "livetv_recordings" ("lineup_item_id", "start_time")`,
	`CREATE INDEX IF NOT EXISTS "idx_livetv_recordings_status" ON "livetv_recordings" ("status", "start_time")`,
	`CREATE INDEX IF NOT EXISTS "idx_cleanup_items_target" ON "cleanup_items" ("kind", "target_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_watchlist_accounts_user" ON "watchlist_accounts" ("user_id", "provider")`,
	`CREATE INDEX IF NOT EXISTS "idx_media_reports_status" ON "media_reports" ("status", "created_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_media_reports_reporter" ON "media_reports" ("reported_by", "status")`,
	`CREATE INDEX IF NOT EXISTS "idx_playback_progress_user_updated" ON "playback_progress" ("user_id", "updated_at")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_devices_user_device" ON "devices" ("userId", "deviceKey")`,
	`CREATE INDEX IF NOT EXISTS "idx_devices_user" ON "devices" ("userId")`,
	`CREATE INDEX IF NOT EXISTS "idx_media_segments_file" ON "media_segments" ("kind", "file_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_media_segments_unique" ON "media_segments" ("kind", "file_id", "type", "start_sec")`,
	`CREATE INDEX IF NOT EXISTS "idx_music_catalog_albums_artist" ON "music_catalog_albums" ("artist_mbid")`,
	`CREATE INDEX IF NOT EXISTS "idx_music_play_state_user_last" ON "music_play_state" ("user_id", "last_played_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_music_play_state_user_track" ON "music_play_state" ("user_id", "track_id")`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "idx_media_likes_user_media" ON "media_likes" ("user_id", "media_kind", "media_id")`,
	`CREATE INDEX IF NOT EXISTS "idx_media_likes_user_kind" ON "media_likes" ("user_id", "media_kind")`,
	`CREATE INDEX IF NOT EXISTS "idx_music_playlists_owner_updated" ON "music_playlists" ("owner_user_id", "updated_at")`,
	`CREATE INDEX IF NOT EXISTS "idx_music_playlist_items_track" ON "music_playlist_items" ("track_id")`
];

function ensureTablesAndIndexes(sqlite: Database.Database): void {
	logger.info('[SchemaSync] Ensuring all tables exist...');
	for (const tableDef of TABLE_DEFINITIONS) {
		try {
			sqlite.prepare(tableDef).run();
		} catch (error) {
			logger.error(
				{
					error: error instanceof Error ? error.message : String(error),
					sql: tableDef.substring(0, 100) + '...'
				},
				'[SchemaSync] Failed to create table'
			);
			throw error;
		}
	}

	logger.info('[SchemaSync] Creating indexes...');
	for (const indexDef of INDEX_DEFINITIONS) {
		try {
			sqlite.prepare(indexDef).run();
		} catch (error) {
			logger.warn(
				{
					error: error instanceof Error ? error.message : String(error)
				},
				'[SchemaSync] Index creation warning'
			);
		}
	}
}

/**
 * All migrations with metadata for tracking.
 * Each migration is tracked individually in the schema_migrations table.
 * Version 1 is the initial schema - handled by TABLE_DEFINITIONS.
 */

export function syncSchema(sqlite: Database.Database): void {
	logger.info('[SchemaSync] Starting schema synchronization');

	// 1. Create the schema_migrations table first (if not exists)
	sqlite
		.prepare(
			`
		CREATE TABLE IF NOT EXISTS "schema_migrations" (
			"version" integer PRIMARY KEY NOT NULL,
			"name" text NOT NULL,
			"checksum" text NOT NULL,
			"applied_at" text NOT NULL,
			"execution_time_ms" integer,
			"success" integer DEFAULT 1
		)
	`
		)
		.run();

	// 2. Backfill records for legacy databases
	backfillMigrationRecords(sqlite, MIGRATIONS);

	// 2.5. Detect and fix schema drift (columns missing despite version saying they should exist)
	detectAndFixSchemaDrift(sqlite);

	// 3. Legacy Live TV cleanup
	if (hasLegacyLiveTvSchema(sqlite)) {
		logger.info('[SchemaSync] Cleaning up legacy Live TV schema');
		cleanupLiveTvTables(sqlite);
	}

	// 4-5. Create all tables and indexes (IF NOT EXISTS)
	ensureTablesAndIndexes(sqlite);

	// 6. Get applied migrations and find pending ones
	const applied = getAppliedMigrations(sqlite);
	const pending = MIGRATIONS.filter((m) => {
		const record = applied.get(m.version);
		// Run if not applied OR if previously failed (success=0)
		return !record || record.success === 0;
	});

	// 7. Apply pending migrations
	if (pending.length > 0) {
		logger.info(
			{
				count: pending.length,
				versions: pending.map((m) => m.version)
			},
			'[SchemaSync] Applying migrations'
		);

		for (const migration of pending) {
			applyMigration(sqlite, migration);
		}

		// On a new install every old migration runs against the current tables, and
		// some of them drop tables that still exist today (v50 drops the portal ones).
		ensureTablesAndIndexes(sqlite);
	}

	// 8. Ensure Better Auth indexes exist after any auth schema repair
	createBetterAuthIndexes(sqlite);

	// 9. Verify schema integrity
	verifySchemaIntegrity(sqlite);

	// 10. Update legacy schema_version for backward compatibility
	setSchemaVersion(sqlite, CURRENT_SCHEMA_VERSION);

	logger.info(
		{
			version: CURRENT_SCHEMA_VERSION
		},
		'[SchemaSync] Schema synchronization complete'
	);
}
