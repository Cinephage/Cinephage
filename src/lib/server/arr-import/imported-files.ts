/**
 * Keeps automatic searches waiting for the files of titles that were imported.
 *
 * Until its files are matched, an imported title looks like it is missing, and a
 * search would download again what is already on the disk. The folders are kept in
 * the database: a restart may cut the import or the scan short.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { monitoringSettings } from '#lib/server/db/schema.js';
import { libraryJobService } from '#lib/server/library/jobs/LibraryJobService.js';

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
		await db.delete(monitoringSettings).where(eq(monitoringSettings.key, SETTING_KEY));
		return false;
	}

	private async folders(): Promise<string[]> {
		const [row] = await db
			.select({ value: monitoringSettings.value })
			.from(monitoringSettings)
			.where(eq(monitoringSettings.key, SETTING_KEY));
		return row ? JSON.parse(row.value) : [];
	}
}

export const importedFiles = new ImportedFiles();
