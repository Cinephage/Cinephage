/** Where an artist or album lives, as its edit dialog shows it. */
export interface MusicLocation {
	rootFolderId: string | null;
	/** Relative to the root folder; null when there is no single folder to show. */
	folderName: string | null;
	hasFiles: boolean;
}
