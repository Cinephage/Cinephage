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
	 * Whether the last scan of the folder got through, and the matching after it.
	 *
	 * The worker marks the scan completed before it enqueues the matching, so a
	 * search in between must not take an older completed match for this scan.
	 */
	private isMatched(rootFolderId: string): boolean {
		const [scan] = libraryJobService.listJobs({
			type: 'scan_root_folder',
			rootFolderId,
			limit: 1
		});
		let job: 'scan_root_folder' | 'match_unmatched' | null = null;
		let reason: string | undefined;
		if (scan?.status !== 'completed') {
			job = 'scan_root_folder';
			reason = scan?.errorMessage ?? scan?.status ?? 'no scan job';
		} else {
			const [match] = libraryJobService.listJobs({
				type: 'match_unmatched',
				rootFolderId,
				limit: 1
			});
			const matched =
				match?.status === 'completed' &&
				scan.completedAt !== null &&
				match.createdAt !== null &&
				match.createdAt >= scan.completedAt;
			if (!matched) {
				job = 'match_unmatched';
				reason =
					match?.status === 'completed'
						? 'completed before this scan'
						: (match?.errorMessage ?? match?.status ?? 'no match job');
			}
		}
		if (job === null) return true;
		logger.warn(
			{ rootFolderId, job, reason },
			'[ArrImport] The files of an imported folder are not matched yet: scanning it again. Searches for missing titles wait until that works or the root folder is removed'
		);
		return false;
	}

	/** Those that were not removed since. */
	private async folders(): Promise<string[]> {
		const [row] = await db
			.select({ value: monitoringSettings.value })
			.from(monitoringSettings)
			.where(eq(monitoringSettings.key, SETTING_KEY));
		if (!row) return [];
		const existing = await db
			.select({ id: rootFolders.id })
			.from(rootFolders)
			.where(inArray(rootFolders.id, JSON.parse(row.value)));
		return existing.map(({ id }) => id);
	}
}

export const importedFiles = new ImportedFiles();
