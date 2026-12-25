/**
 * Low-disk-space notifications for root folders.
 *
 * Runs on the hourly request sweep: refreshes each root folder's cached free
 * space (also what the dashboard and the *arr `diskspace` endpoint read),
 * then fires `low_disk_space` once per crossing below the configured
 * threshold. Re-arming needs free space back above threshold + 10%.
 */

import { stat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { getRootFolderService } from '#lib/server/downloadClients/RootFolderService.js';
import { createChildLogger } from '#lib/logging/index.js';
import { publishLowDiskSpace } from './app-events.js';
import { TransitionLatch, lowDiskSignal } from './transitions.js';

const logger = createChildLogger({ module: 'LowDiskSpaceCheck', logDomain: 'system' });

export const LOW_DISK_THRESHOLD_SETTING_KEY = 'notifications_low_disk_threshold_gb';
/** Default threshold in GiB; 0 turns the check off. */
export const DEFAULT_LOW_DISK_THRESHOLD_GB = 10;
export const MAX_LOW_DISK_THRESHOLD_GB = 100_000;

const GiB = 1024 ** 3;

export async function getLowDiskThresholdGb(): Promise<number> {
	const row = await db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, LOW_DISK_THRESHOLD_SETTING_KEY))
		.get();
	if (!row) return DEFAULT_LOW_DISK_THRESHOLD_GB;
	const parsed = Number(row.value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_LOW_DISK_THRESHOLD_GB;
}

export async function setLowDiskThresholdGb(value: number): Promise<void> {
	const stored = String(value);
	await db
		.insert(settings)
		.values({ key: LOW_DISK_THRESHOLD_SETTING_KEY, value: stored })
		.onConflictDoUpdate({ target: settings.key, set: { value: stored } });
}

const latch = new TransitionLatch();

async function deviceOf(path: string): Promise<number | null> {
	try {
		return (await stat(path)).dev;
	} catch {
		return null;
	}
}

/**
 * Checks every writable root folder. Folders sharing one filesystem alert
 * once per run, not once per folder. Returns how many alerts were sent.
 */
export async function checkLowDiskSpace(): Promise<number> {
	const thresholdGb = await getLowDiskThresholdGb();
	const thresholdBytes = Math.round(thresholdGb * GiB);

	const service = getRootFolderService();
	await service.refreshFreeSpace();
	const folders = await service.getFolders();

	const alertedDevices = new Set<number>();
	let sent = 0;
	for (const folder of folders) {
		if (folder.readOnly) continue;
		const signal = lowDiskSignal(folder.freeSpaceBytes, folder.totalSpaceBytes, thresholdBytes);
		if (!latch.observe(folder.id, signal)) continue;

		const device = await deviceOf(folder.path);
		if (device !== null) {
			if (alertedDevices.has(device)) continue;
			alertedDevices.add(device);
		}

		logger.warn(
			{ path: folder.path, freeBytes: folder.freeSpaceBytes, thresholdBytes },
			'Root folder free space below threshold'
		);
		publishLowDiskSpace({
			path: folder.path,
			label: folder.name,
			freeBytes: folder.freeSpaceBytes ?? 0,
			totalBytes: folder.totalSpaceBytes ?? null,
			thresholdBytes
		});
		sent++;
	}
	return sent;
}
