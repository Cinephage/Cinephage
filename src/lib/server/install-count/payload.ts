import type { InstallAge, InstallCountPayload, InstallKind } from '#lib/shared/install-count.js';
import { resolveAppVersion } from '#lib/server/version.js';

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

export function buildPayload(
	installedAt: Date | null,
	now: Date,
	installId?: string | null
): InstallCountPayload {
	const payload: InstallCountPayload = {
		// The build that runs, not the release announced to the gateway.
		version: countedVersion(resolveAppVersion()),
		install: installKind(),
		age: installAge(installedAt, now)
	};
	if (installId) {
		payload.install_id = installId;
	}
	return payload;
}
