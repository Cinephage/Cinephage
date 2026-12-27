/**
 * The weekly telemetry message: what is sent, and what the administrator is
 * shown before agreeing to it.
 */

export const TELEMETRY_SCHEMA_VERSION = 1 as const;

export type InstallKind = 'docker' | 'unraid' | 'proxmox' | 'other';
export type InstallAge = '0-1w' | '1-4w' | '1-6m' | '6m+';
export type TelemetryPlatform = 'linux' | 'windows' | 'macos' | 'other';
export type TelemetryArch = 'x64' | 'arm64' | 'other';

export type UserBucket = '0' | '1' | '2-5' | '6-20' | '21+';
export type AdminBucket = '0' | '1' | '2-5' | '6+';
export type SmallBucket = '0' | '1' | '2-5' | '6+';
export type LibraryBucket = '0' | '1-3' | '4-10' | '11+';
export type CatalogBucket = '0' | '1-100' | '101-1000' | '1001-10000' | '10001+';
export type ActivityBucket = '0' | '1-5' | '6-20' | '21-100' | '101+';
export type MediaServerBucket = '0' | '1' | '2+';

export const TELEMETRY_SECTIONS = [
	'users',
	'libraries',
	'catalog',
	'features',
	'activity'
] as const;
export type TelemetrySection = (typeof TELEMETRY_SECTIONS)[number];
export type TelemetrySections = Record<TelemetrySection, boolean>;

/** New sections start included once the administrator opts in; each can be turned off. */
export const DEFAULT_TELEMETRY_SECTIONS: TelemetrySections = {
	users: true,
	libraries: true,
	catalog: true,
	features: true,
	activity: true
};

export interface TelemetryUsers {
	total: UserBucket;
	admins: AdminBucket;
	active_7d: UserBucket;
}

export interface TelemetryLibraries {
	movie: LibraryBucket;
	tv: LibraryBucket;
	music: LibraryBucket;
}

export interface TelemetryCatalog {
	movies: CatalogBucket;
	series: CatalogBucket;
	episodes: CatalogBucket;
	albums: CatalogBucket;
	tracks: CatalogBucket;
}

export interface TelemetryFeatures {
	cinephage_network: 'off' | 'on' | 'registered';
	indexers: SmallBucket;
	download_clients: SmallBucket;
	media_servers: {
		jellyfin: MediaServerBucket;
		plex: MediaServerBucket;
		emby: MediaServerBucket;
	};
	subtitles_providers: SmallBucket;
	notifications: SmallBucket;
	live_tv_accounts: SmallBucket;
	live_tv_channels: CatalogBucket;
	music: boolean;
	requests_7d: ActivityBucket;
	watchlists: SmallBucket;
	smart_lists: SmallBucket;
	cleanup_rules: SmallBucket;
}

export interface TelemetryActivity {
	downloads_7d: ActivityBucket;
	plays_7d: ActivityBucket;
}

/** Everything that leaves the install. Adding a field needs a new consent. */
export interface InstallCountPayload {
	schema_version: 1;
	report_id: string;
	/** Added only after the administrator turns on the installation ID. */
	install_id?: string;
	version: string;
	install: InstallKind;
	age: InstallAge;
	platform: TelemetryPlatform;
	arch: TelemetryArch;
	users?: TelemetryUsers;
	libraries?: TelemetryLibraries;
	catalog?: TelemetryCatalog;
	features?: TelemetryFeatures;
	activity?: TelemetryActivity;
}

export interface InstallCountStatus {
	/** Null until an administrator answered; nothing is sent before a yes. */
	enabled: boolean | null;
	/** What the next message would contain. */
	payload: InstallCountPayload;
	lastSentAt: string | null;
	/** The random installation ID switch, separate from the main consent. */
	idEnabled: boolean;
	/** The optional sections currently included in the message. */
	sections: TelemetrySections;
}
