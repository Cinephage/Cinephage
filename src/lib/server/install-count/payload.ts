import { TELEMETRY_SCHEMA_VERSION } from '#lib/shared/install-count.js';
import type {
	InstallAge,
	InstallCountPayload,
	InstallKind,
	TelemetryArch,
	TelemetryPlatform
} from '#lib/shared/install-count.js';
import { resolveAppVersion } from '#lib/server/version.js';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const DAY_MS = 24 * 60 * 60 * 1000;

export type TelemetryBase = Omit<
	InstallCountPayload,
	'system' | 'runtime' | 'playback' | 'features' | 'omitted'
>;

/** A release as "1.2.3"; every other build is "dev", never its number or commit. */
export function countedVersion(version: string): string {
	return /^v?(\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(version)?.[1] ?? 'dev';
}

interface InstallMarkers {
	docker?: boolean;
	podman?: boolean;
}

/**
 * How this copy of Cinephage is deployed. The image and LXC installer set
 * CINEPHAGE_INSTALL; Unraid is recognised from its HOST_OS. Container markers
 * catch images built from something other than our Dockerfile.
 */
export function installKind(
	env: NodeJS.ProcessEnv = process.env,
	markers: InstallMarkers = {
		docker: existsSync('/.dockerenv'),
		podman: existsSync('/run/.containerenv')
	}
): InstallKind {
	// Unraid sets this on every container it starts.
	if (env.HOST_OS?.toLowerCase() === 'unraid') return 'unraid';
	// The image bakes CINEPHAGE_INSTALL=docker, so these runtime markers have
	// to win over that value when the image is run by Kubernetes or Podman.
	if (env.KUBERNETES_SERVICE_HOST) return 'kubernetes';
	if (markers.podman) return 'podman';
	const kind = env.CINEPHAGE_INSTALL?.toLowerCase();
	if (kind === 'docker' || kind === 'proxmox' || kind === 'podman' || kind === 'kubernetes') {
		return kind;
	}
	if (kind) return 'other';
	if (markers.docker) return 'docker';
	return 'native';
}

/** A wide range, so the age cannot single out an install. */
export function installAge(installedAt: Date | null, now: Date): InstallAge {
	const days = installedAt ? (now.getTime() - installedAt.getTime()) / DAY_MS : 0;
	if (days >= 180) return '6m+';
	if (days >= 28) return '1-6m';
	if (days >= 7) return '1-4w';
	return '0-1w';
}

export function platformFamily(platform: string = process.platform): TelemetryPlatform {
	if (platform === 'linux' || platform === 'win32' || platform === 'darwin') {
		return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
	}
	return 'other';
}

export function archFamily(arch: string = process.arch): TelemetryArch {
	if (arch === 'x64' || arch === 'arm64') return arch;
	return 'other';
}

export function buildBasePayload(
	installedAt: Date | null,
	now: Date,
	installId?: string | null,
	reportId: string = randomUUID()
): TelemetryBase {
	const payload: TelemetryBase = {
		schema_version: TELEMETRY_SCHEMA_VERSION,
		report_id: reportId,
		version: countedVersion(resolveAppVersion()),
		install: installKind(),
		age: installAge(installedAt, now),
		platform: platformFamily(),
		arch: archFamily()
	};
	if (installId) {
		payload.install_id = installId;
	}
	return payload;
}
