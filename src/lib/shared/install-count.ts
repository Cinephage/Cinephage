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

/**
 * Optional rows an administrator can leave out. Each key matches one visible
 * row in the settings preview; omitted values are absent from the payload and
 * named in its `omitted` list. Base install metadata and the installation ID
 * (created with the opt-in) are always included while telemetry is on.
 */
export const TELEMETRY_OMITTABLE_FIELDS = [
	'system.os',
	'system.kernel',
	'system.cpu_model',
	'system.cores',
	'system.memory_gb',
	'system.gpu',
	'runtime.node',
	'runtime.ffmpeg',
	'runtime.database_schema_version',
	'playback.transcode_acceleration',
	'playback.hardware_decode',
	'playback.hardware_tonemap',
	'playback.adaptive_bitrate',
	'features.cinephage_network',
	'features.indexers',
	'features.download_clients',
	'features.media_servers',
	'features.subtitles',
	'features.notifications',
	'features.live_tv',
	'features.music'
] as const;

export type TelemetryOmittableField = (typeof TELEMETRY_OMITTABLE_FIELDS)[number];

/** Keep only known keys, deduplicated, in the canonical preview order. */
export function orderOmittedTelemetryFields(values: Iterable<string>): TelemetryOmittableField[] {
	const chosen = new Set(values);
	return TELEMETRY_OMITTABLE_FIELDS.filter((field) => chosen.has(field));
}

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

/** `system.os` controls both `distro` and `os_version`. */
export type TelemetrySystem = Partial<TelemetrySystemBase> & {
	gpu?: TelemetryGpu[];
};

/** Runtime versions that help triage reports. */
export interface TelemetryRuntime {
	node?: string | null;
	ffmpeg?: string | null;
	database_schema_version?: number | null;
}

/** Saved playback settings that say which transcode features are on. */
export interface TelemetryPlayback {
	transcode_acceleration?: 'auto' | 'nvenc' | 'vaapi' | 'off';
	hardware_decode?: boolean;
	hardware_tonemap?: boolean;
	adaptive_bitrate?: 'auto' | 'on' | 'off';
}

/**
 * Connected services and features. Service kinds are wire ids from the app's
 * registries (e.g. qbittorrent, opensubtitles, discord, m3u), never configured
 * names, hosts or credentials.
 */
export interface TelemetryFeatures {
	cinephage_network?: boolean;
	indexers?: boolean;
	download_clients?: string[];
	media_servers?: {
		jellyfin: boolean;
		plex: boolean;
		emby: boolean;
	};
	subtitles?: string[];
	notifications?: string[];
	live_tv?: string[];
	music?: boolean;
}

/** Everything that leaves the install. Adding a field needs a new consent. */
export interface InstallCountPayload {
	schema_version: 1;
	report_id: string;
	/** Random ID for this install, created on first server start and sent with every report while telemetry is on. */
	install_id: string;
	version: string;
	install: InstallKind;
	age: InstallAge;
	platform: TelemetryPlatform;
	arch: TelemetryArch;
	/** Present when the administrator left at least one optional row out. */
	omitted?: TelemetryOmittableField[];
	system?: TelemetrySystem;
	runtime?: TelemetryRuntime;
	playback?: TelemetryPlayback;
	features?: TelemetryFeatures;
}

export interface InstallCountStatus {
	/** Null until an administrator answered; nothing is sent before a yes. */
	enabled: boolean | null;
	/** What the next message would contain. */
	payload: InstallCountPayload;
	lastSentAt: string | null;
}
