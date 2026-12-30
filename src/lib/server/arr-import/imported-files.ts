/**
 * Keeps automatic searches waiting for the files of titles that were imported.
 *
 * Until its files are matched, an imported title looks like it is missing, and a
 * search would download again what is already on the disk. The folders are kept in
 * the database: a restart may cut the import or the scan short.
 *
 * A scan that fails, because another one is running or the folder cannot be read,
 * is asked for again each time a search asks. The searches wait until a scan got
 * through or the folder is removed: a library must not be downloaded again because
 * its folder cannot be read for a while. A share that leaves an empty folder behind
 * is not noticed: its scan gets through.
 */

import { eq, inArray } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import { monitoringSettings, rootFolders } from '#lib/server/db/schema.js';
import { libraryJobService } from '#lib/server/library/jobs/LibraryJobService.js';

const logger = createChildLogger({ module: 'ArrImport', logDomain: 'system' });

const SETTING_KEY = 'arr_import_folders_to_match';

/** Imported folders whose files are not matched yet: searches for missing titles wait. */
export interface ImportWait {
	folders: {
		id: string;
		name: string;
		path: string;
		/** The last scan or matching did not get through, and none is under way. */
		failed: boolean;
		error: string | null;
	}[];
}

interface Blocker {
	job: 'scan_root_folder' | 'match_unmatched';
	/** For the log. */
	reason: string;
	failed: boolean;
	error: string | null;
}

function blockedBy(
	type: Blocker['job'],
	job: { status: string; errorMessage: string | null } | undefined,
	missing: string
): Blocker {
	return {
		job: type,
		reason: job?.errorMessage ?? job?.status ?? missing,
		failed: job?.status === 'failed' || job?.status === 'cancelled',
		error: job?.errorMessage ?? null
	};
}

export class ImportedFiles {
	private importing = false;
	/** Whether this process asked for the scans. */
	private scanned = false;

	/** Titles are about to be added to these folders. */
	async expect(folderIds: string[]): Promise<void> {
		this.importing = true;
		this.scanned = false;
		const value = JSON.stringify([...new Set([...(await this.folders()), ...folderIds])]);
		await db
			.insert(monitoringSettings)
			.values({ key: SETTING_KEY, value })
			.onConflictDoUpdate({ target: monitoringSettings.key, set: { value } });
	}

	/** The titles are there: their files can be matched to them. */
	async match(): Promise<void> {
		for (const id of await this.folders()) libraryJobService.enqueueRootFolderScan(id);
		this.scanned = true;
		this.importing = false;
	}

	async areWaiting(): Promise<boolean> {
		if (this.importing) return true;
		const folders = await this.folders();
		if (folders.length === 0) return false;
		const active = libraryJobService
			.listActiveJobs()
			.some(({ rootFolderId }) => rootFolderId !== null && folders.includes(rootFolderId));
		if (active) return true;
		if (!this.scanned) {
			await this.match();
			return true;
		}
		const unmatched = folders.filter((id) => !this.isMatched(id));
		if (unmatched.length > 0) {
			for (const id of unmatched) libraryJobService.enqueueRootFolderScan(id);
			return true;
		}
		await db.delete(monitoringSettings).where(eq(monitoringSettings.key, SETTING_KEY));
		return false;
	}

	/**
	 * What the searches wait for, or null. Only reads: unlike `areWaiting`, it neither
	 * asks for a scan nor ends the wait, so a page can show it.
	 */
	async status(): Promise<ImportWait | null> {
		const folders = await this.existingFolders();
		if (this.importing) {
			return { folders: folders.map((folder) => ({ ...folder, failed: false, error: null })) };
		}
		const active = new Set(libraryJobService.listActiveJobs().map((job) => job.rootFolderId));
		const waiting = folders.flatMap((folder) => {
			if (active.has(folder.id)) return [{ ...folder, failed: false, error: null }];
			const blocker = this.blocker(folder.id);
			// After a restart, the next search scans the folders again in any case.
			if (!blocker && this.scanned) return [];
			return [{ ...folder, failed: blocker?.failed ?? false, error: blocker?.error ?? null }];
		});
		return waiting.length > 0 ? { folders: waiting } : null;
	}

	/** Whether the last scan of the folder got through, and the matching after it. */
	private isMatched(rootFolderId: string): boolean {
		const blocker = this.blocker(rootFolderId);
		if (!blocker) return true;
		logger.warn(
			{ rootFolderId, job: blocker.job, reason: blocker.reason },
			'[ArrImport] The files of an imported folder are not matched yet: scanning it again. Searches for missing titles wait until that works or the root folder is removed'
		);
		return false;
	}

	/**
	 * The job that keeps the files of the folder from being matched, if any.
	 *
	 * The worker marks the scan completed before it enqueues the matching, so a
	 * search in between must not take an older completed match for this scan.
	 */
	private blocker(rootFolderId: string): Blocker | null {
		const [scan] = libraryJobService.listJobs({
			type: 'scan_root_folder',
			rootFolderId,
			limit: 1
		});
		if (scan?.status !== 'completed') return blockedBy('scan_root_folder', scan, 'no scan job');
		const [match] = libraryJobService.listJobs({
			type: 'match_unmatched',
			rootFolderId,
			limit: 1
		});
		if (match?.status !== 'completed') return blockedBy('match_unmatched', match, 'no match job');
		const followsScan =
			scan.completedAt !== null && match.createdAt !== null && match.createdAt >= scan.completedAt;
		return followsScan
			? null
			: {
					job: 'match_unmatched',
					reason: 'completed before this scan',
					failed: false,
					error: null
				};
	}

	private async folders(): Promise<string[]> {
		return (await this.existingFolders()).map(({ id }) => id);
	}

	/** Those that were not removed since. */
	private async existingFolders(): Promise<{ id: string; name: string; path: string }[]> {
		const [row] = await db
			.select({ value: monitoringSettings.value })
			.from(monitoringSettings)
			.where(eq(monitoringSettings.key, SETTING_KEY));
		if (!row) return [];
		return db
			.select({ id: rootFolders.id, name: rootFolders.name, path: rootFolders.path })
			.from(rootFolders)
			.where(inArray(rootFolders.id, JSON.parse(row.value)));
	}
}

export const importedFiles = new ImportedFiles();
