/**
 * The weekly telemetry message: what is sent, and what the administrator is
 * shown before agreeing to it.
 */

export const TELEMETRY_SCHEMA_VERSION = 1 as const;

export type InstallKind = 'docker' | 'unraid' | 'proxmox' | 'other';
export type InstallAge = '0-1w' | '1-4w' | '1-6m' | '6m+';
export type TelemetryPlatform = 'linux' | 'windows' | 'macos' | 'other';
export type TelemetryArch = 'x64' | 'arm64' | 'other';

/** Whether each connected service or feature is in use. No counts or names. */
export interface TelemetryFeatures {
	cinephage_network: boolean;
	indexers: boolean;
	download_clients: boolean;
	media_servers: {
		jellyfin: boolean;
		plex: boolean;
		emby: boolean;
	};
	subtitles: boolean;
	notifications: boolean;
	live_tv: boolean;
	music: boolean;
}

/** Everything that leaves the install. Adding a field needs a new consent. */
export interface InstallCountPayload {
	schema_version: 1;
	report_id: string;
	/** Random ID for this install, created with the telemetry opt-in. */
	install_id?: string;
	version: string;
	install: InstallKind;
	age: InstallAge;
	platform: TelemetryPlatform;
	arch: TelemetryArch;
	features: TelemetryFeatures;
}

export interface InstallCountStatus {
	/** Null until an administrator answered; nothing is sent before a yes. */
	enabled: boolean | null;
	/** What the next message would contain. */
	payload: InstallCountPayload;
	lastSentAt: string | null;
}
