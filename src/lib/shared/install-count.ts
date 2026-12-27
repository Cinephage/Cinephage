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
export type TelemetryGpuVendor = 'intel' | 'amd' | 'nvidia' | 'other';
export type TelemetryGpuEncoder = 'nvenc' | 'vaapi';

/** One graphics card visible to the app and what its encoder can do. */
export interface TelemetryGpu {
	vendor: TelemetryGpuVendor;
	/** Product name when known (e.g. NVIDIA GeForce RTX 4070 SUPER); null for a bare make. */
	model: string | null;
	encoder: TelemetryGpuEncoder;
	/** The test encode passed. */
	works: boolean;
	/** Its driver converts HDR to SDR. */
	tonemap: boolean;
}

/** Host OS and basic hardware. No hostnames, serials or machine identifiers. */
export interface TelemetrySystemBase {
	distro: TelemetryDistro;
	/** VERSION_ID from os-release, when it is a simple number (e.g. "13", "24.04"). */
	os_version: string | null;
	/** Linux kernel major.minor (e.g. "6.18"); null off Linux. */
	kernel: string | null;
	cpu_model: string | null;
	/** Logical CPUs available to the process. */
	cores: number | null;
	memory_gb: number | null;
}

export interface TelemetrySystem extends TelemetrySystemBase {
	gpu: TelemetryGpu[];
}

/** Runtime versions that help triage reports. */
export interface TelemetryRuntime {
	node: string | null;
	ffmpeg: string | null;
	database_schema_version: number | null;
}

/** Saved playback settings that say which transcode features are on. */
export interface TelemetryPlayback {
	transcode_acceleration: 'auto' | 'nvenc' | 'vaapi' | 'off';
	hardware_decode: boolean;
	hardware_tonemap: boolean;
	adaptive_bitrate: 'auto' | 'on' | 'off';
}

/**
 * Connected services and features. Service kinds are wire ids from the app's
 * registries (e.g. qbittorrent, opensubtitles, discord, m3u), never configured
 * names, hosts or credentials.
 */
export interface TelemetryFeatures {
	cinephage_network: boolean;
	indexers: boolean;
	download_clients: string[];
	media_servers: {
		jellyfin: boolean;
		plex: boolean;
		emby: boolean;
	};
	subtitles: string[];
	notifications: string[];
	live_tv: string[];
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
	runtime: TelemetryRuntime;
	playback: TelemetryPlayback;
	features: TelemetryFeatures;
}

export interface InstallCountStatus {
	/** Null until an administrator answered; nothing is sent before a yes. */
	enabled: boolean | null;
	/** What the next message would contain. */
	payload: InstallCountPayload;
	lastSentAt: string | null;
}
