/**
 * Recovery of a download whose release is proven to be at fault: another
 * release is searched for, and a job without any video is removed. This module holds the switch
 * and the limits; DownloadMonitorService.startImportRecovery() acts on them.
 */
import { eq, like } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { deadDownloadSearches, monitoringSettings } from '#lib/server/db/schema.js';

/** Key in monitoring_settings. */
export const IMPORT_RECOVERY_SETTING_KEY = 'import_recovery_enabled';

/** Off unless the user turned it on: recovery grabs again and can delete a download. */
export function parseImportRecoveryEnabled(raw: string | null | undefined): boolean {
	return raw === 'true';
}

/** Never throws: a setting that cannot be read must not delete anything. */
export async function isImportRecoveryEnabled(): Promise<boolean> {
	try {
		const [row] = await db
			.select({ value: monitoringSettings.value })
			.from(monitoringSettings)
			.where(eq(monitoringSettings.key, IMPORT_RECOVERY_SETTING_KEY));
		return parseImportRecoveryEnabled(row?.value);
	} catch {
		return false;
	}
}

/** At most this many recoveries of one movie or episode in 24 hours. */
export const IMPORT_RECOVERY_MAX_PER_ITEM = 3;

/**
 * At most this many downloads are replaced in one hour, whatever they are for,
 * so that a wave of bad releases (or a mistake in the verdict) does not empty
 * the whole queue. A season pack counts as one, but its episodes are searched
 * for one by one and may each be grabbed.
 */
export const IMPORT_RECOVERY_MAX_PER_HOUR = 5;

/**
 * Stored on the queue row before anything is removed or searched, and replaced
 * by the final message right after. It only stays when a crash or a failed
 * write came in between, so it has to be true whatever was done by then.
 */
export function interruptedRecoveryMessage(reason: string, removesJob: boolean): string {
	return (
		`${reason}, replacement interrupted: ` +
		(removesJob ? 'the download client may still have the job, ' : '') +
		'the next search looks for another release'
	);
}

const HOUR_MS = 60 * 60 * 1000;
const SEPARATOR = '#';

/**
 * The row that records a recovery in dead_download_searches:
 * `movie:<id>#<queue id>`. The plain key (`movie:<id>`) of the search after a
 * dead download holds one row per item and can only say whether there was a
 * search; one row per recovery can be counted. Neither limit reads the rows
 * of the other.
 */
export function importRecoveryKey(targetKey: string, queueItemId: string): string {
	return `${targetKey}${SEPARATOR}${queueItemId}`;
}

export interface RecentImportRecoveries {
	/** Recoveries of the last 24 hours by target key. */
	perTarget: Map<string, number>;
	/** Downloads recovered in the last hour; a season pack is one. */
	lastHour: number;
	/** Queue items recovered in the last 24 hours. */
	queueItems: Set<string>;
}

export async function getRecentImportRecoveries(now = Date.now()): Promise<RecentImportRecoveries> {
	// The table only holds the searches of about one day, so counting here is
	// simpler than a query per target and just as cheap.
	const rows = await db
		.select()
		.from(deadDownloadSearches)
		.where(like(deadDownloadSearches.targetKey, `%${SEPARATOR}%`));

	const perTarget = new Map<string, number>();
	const queueItems = new Set<string>();
	const queueItemsLastHour = new Set<string>();
	for (const row of rows) {
		const age = now - new Date(row.searchedAt).getTime();
		if (age >= 24 * HOUR_MS) continue;
		const [targetKey, queueItemId] = row.targetKey.split(SEPARATOR);
		perTarget.set(targetKey, (perTarget.get(targetKey) ?? 0) + 1);
		queueItems.add(queueItemId);
		if (age < HOUR_MS) queueItemsLastHour.add(queueItemId);
	}
	return { perTarget, lastHour: queueItemsLastHour.size, queueItems };
}
