import { TELEMETRY_SCHEMA_VERSION } from '#lib/shared/install-count.js';
import type {
	ActivityBucket,
	AdminBucket,
	CatalogBucket,
	InstallAge,
	InstallCountPayload,
	InstallKind,
	LibraryBucket,
	MediaServerBucket,
	SmallBucket,
	TelemetryArch,
	TelemetryPlatform,
	UserBucket
} from '#lib/shared/install-count.js';
import { resolveAppVersion } from '#lib/server/version.js';
import { randomUUID } from 'node:crypto';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A release as "1.2.3"; every other build is "dev", never its number or commit. */
export function countedVersion(version: string): string {
	return /^v?(\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(version)?.[1] ?? 'dev';
}

export function installKind(env: NodeJS.ProcessEnv = process.env): InstallKind {
	// Unraid sets this on every container it starts.
	if (env.HOST_OS?.toLowerCase() === 'unraid') return 'unraid';
	const kind = env.CINEPHAGE_INSTALL;
	return kind === 'docker' || kind === 'proxmox' ? kind : 'other';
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

export function bucketUsers(value: number): UserBucket {
	if (value <= 0) return '0';
	if (value === 1) return '1';
	if (value <= 5) return '2-5';
	if (value <= 20) return '6-20';
	return '21+';
}

export function bucketAdmins(value: number): AdminBucket {
	if (value <= 0) return '0';
	if (value === 1) return '1';
	if (value <= 5) return '2-5';
	return '6+';
}

export function bucketSmall(value: number): SmallBucket {
	if (value <= 0) return '0';
	if (value === 1) return '1';
	if (value <= 5) return '2-5';
	return '6+';
}

export function bucketLibraries(value: number): LibraryBucket {
	if (value <= 0) return '0';
	if (value <= 3) return '1-3';
	if (value <= 10) return '4-10';
	return '11+';
}

export function bucketCatalog(value: number): CatalogBucket {
	if (value <= 0) return '0';
	if (value <= 100) return '1-100';
	if (value <= 1000) return '101-1000';
	if (value <= 10000) return '1001-10000';
	return '10001+';
}

export function bucketActivity(value: number): ActivityBucket {
	if (value <= 0) return '0';
	if (value <= 5) return '1-5';
	if (value <= 20) return '6-20';
	if (value <= 100) return '21-100';
	return '101+';
}

export function bucketMediaServers(value: number): MediaServerBucket {
	if (value <= 0) return '0';
	if (value === 1) return '1';
	return '2+';
}

export function buildBasePayload(
	installedAt: Date | null,
	now: Date,
	installId?: string | null,
	reportId: string = randomUUID()
): InstallCountPayload {
	const payload: InstallCountPayload = {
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
