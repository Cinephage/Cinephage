/**
 * The weekly telemetry message: what is sent, and what the administrator is
 * shown before agreeing to it.
 */

export const TELEMETRY_SCHEMA_VERSION = 1 as const;

export type InstallKind =
	'docker' | 'unraid' | 'proxmox' | 'podman' | 'kubernetes' | 'native' | 'other';
export type InstallAge = '0-1w' | '1-4w' | '1-6m' | '6m+';
export type TelemetryPlatform = 'linux' | 'windows' | 'macos' | 'other';
export type TelemetryArch = 'x64' | 'arm64' | 'other';
export type TelemetryDistro =
	| 'debian'
	| 'ubuntu'
	| 'unraid'
	| 'alpine'
	| 'truenas'
	| 'synology'
	| 'fedora'
	| 'rhel'
	| 'arch'
	| 'windows'
	| 'macos'
	| 'other';
export type TelemetryGpuVendor = 'intel' | 'amd' | 'nvidia';

/** Host hardware and OS family. No hostnames, serials or machine identifiers. */
export interface TelemetrySystem {
	distro: TelemetryDistro;
	/** VERSION_ID from os-release, when it is a simple number (e.g. "13", "24.04"). */
	os_version: string | null;
	/** Linux kernel major.minor (e.g. "6.18"); null off Linux. */
	kernel: string | null;
	cpu_model: string | null;
	/** Logical CPUs available to the process. */
	cores: number | null;
	memory_gb: number | null;
	/** GPU vendors with a device visible to the app, in a fixed order. */
	gpu: TelemetryGpuVendor[];
}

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
	system: TelemetrySystem;
	features: TelemetryFeatures;
}

export interface InstallCountStatus {
	/** Null until an administrator answered; nothing is sent before a yes. */
	enabled: boolean | null;
	/** What the next message would contain. */
	payload: InstallCountPayload;
	lastSentAt: string | null;
}
