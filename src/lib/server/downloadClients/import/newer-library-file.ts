/**
 * A finished download can reach the importer long after it was grabbed, for
 * example one that failed and that the client reports again days later. It was
 * grabbed for the library as it was then. If the title got a file since,
 * importing it now could replace that file with a worse one.
 *
 * The rule: a queue row with no active acquisition record (acquisition_intents
 * by queue_id) does not replace a file that was added after the row's addedAt.
 * A row is held only if it was grabbed and a retry can reserve its place again:
 * rows with an origin (linked on the Unmatched tab) and series rows without an
 * episode list are never held. What an earlier try of the same download left at
 * its destination does not count, see isOwnLeftover().
 *
 * A grab reserves its place with an active record. Failing the row fails the
 * record, and a row that comes back does not get a new one, so another grab can
 * fill the place. Rows without any record are held the same way: rows from
 * before v0.18.0 and rows re-linked from history. A row with a cancelled record
 * does not come back: it is deleted or 'removed'. A retry by a person gives a
 * held row an active record again, see rearmHeldDownload().
 */

import { basename, extname } from 'node:path';
import { acquisitionService } from '#lib/server/acquisition/AcquisitionService.js';
import type { downloadQueue } from '#lib/server/db/schema.js';
import { RETRY_WHEN_MONITORED } from './unmonitored-episodes.js';

type QueueRow = typeof downloadQueue.$inferSelect;

/** How the message of a held row starts. A retry knows such a row by it. */
export const HELD_BACK = 'Not imported: this download no longer holds the place for its title';

/**
 * What an earlier try of a download left at its destination and a scan has
 * listed: a half copy, or a whole one whose database entry failed. An import
 * writes the release as sceneName; a scan writes none, or, where it matches the
 * file to a title, the name of the file itself. A file from the import wizard
 * looks the same, so there is a leftover only after the row has tried an import
 * (importFailed covers a retry from the reports, which sets the count to 0).
 * After such a try, a file that a person put there, not larger than the
 * download, is replaced like any old file.
 */
export function isOwnLeftover(
	row: Pick<QueueRow, 'importAttempts' | 'importFailed'>,
	file: { relativePath: string; sceneName: string | null; size: number | null },
	destination: string,
	downloadSize: number
): boolean {
	if (!row.importAttempts && !row.importFailed) return false;
	return (
		file.relativePath === destination &&
		(!file.sceneName || file.sceneName === basename(destination, extname(destination))) &&
		(file.size ?? 0) <= downloadSize
	);
}

/**
 * Whether the importer must leave the library alone: one of these files was
 * added after the grab and the row holds no active record.
 *
 * dateAdded is set when a file is imported, also when the same content is
 * imported once more, and when a scan finds a file for the first time, which
 * includes a file that was renamed or moved outside Cinephage. Renames by
 * Cinephage and probes do not set it.
 */
export function arrivedSinceGrab(
	row: Pick<QueueRow, 'id' | 'addedAt' | 'origin' | 'seriesId' | 'episodeIds'>,
	files: { dateAdded: string | null }[]
): boolean {
	if (row.origin || (row.seriesId && !row.episodeIds?.length)) return false;
	const grabbedAt = Date.parse(row.addedAt ?? '');
	const hasNewer = files.some((file) => Date.parse(file.dateAdded ?? '') > grabbedAt);
	return hasNewer && !acquisitionService.findActiveByQueueId(row.id);
}

/** Held back for a newer file in the library, see holdBackImport(). */
function lostItsPlace(row: Pick<QueueRow, 'importFailed' | 'errorMessage'>): boolean {
	return Boolean(row.importFailed && row.errorMessage?.startsWith(HELD_BACK));
}

/**
 * Whether the importer left the row alone without a fault of the release: for
 * a newer file in the library, or because none of its episodes is monitored.
 * Both messages offer a retry, and its attempts count anew.
 */
export function isHeldDownload(row: Pick<QueueRow, 'importFailed' | 'errorMessage'>): boolean {
	return (
		lostItsPlace(row) ||
		Boolean(row.importFailed && row.errorMessage?.includes(RETRY_WHEN_MONITORED))
	);
}

/**
 * For a retry by a person: a row that was held back for a newer file gets an
 * active record again, so that the import replaces what it normally would.
 * Fails when another download holds the place. Any other row is left as it is,
 * also one that was left for unmonitored episodes: its retry replaces nothing
 * the library got since the grab.
 */
export async function rearmHeldDownload(
	row: Pick<QueueRow, 'id' | 'importFailed' | 'errorMessage'>
): Promise<{ ok: true } | { ok: false; reason: string }> {
	return lostItsPlace(row) ? acquisitionService.rearmForQueueId(row.id) : { ok: true };
}
