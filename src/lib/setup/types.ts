/**
 * Shapes shared by the setup assistant's page and its API.
 * Free of server imports, so components can use it.
 */

/** Steps after the admin account, in the order they are shown. */
export const SETUP_STEPS = ['folders', 'downloads', 'media-server', 'metadata', 'finish'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export const SETUP_FOLDER_KINDS = [
	'movies',
	'series',
	'anime-movies',
	'anime-series',
	'music'
] as const;
export type SetupFolderKind = (typeof SETUP_FOLDER_KINDS)[number];

export interface SetupFolderRequest {
	kind: SetupFolderKind;
	path: string;
	/** Whether media found in the folder is monitored, so also downloaded for. On when absent. */
	monitorFound?: boolean;
}

export interface SetupFolderSuggestion {
	kind: SetupFolderKind;
	/** Empty when no media location was found to propose one in. */
	path: string;
	/** The folder is already there, so its files will be added to the library. */
	exists: boolean;
	/** Ticked by default. */
	recommended: boolean;
	/** Already a root folder of this library. */
	configured: boolean;
}

/** A program the installer started beside Cinephage. Never carries its password. */
export interface SetupStackProgram {
	id: string;
	name: string;
	/** Port of its web page on the host, for a link built from the visitor's address. */
	webPort: number | null;
	/** True once Cinephage is connected to it. */
	connected: boolean;
}

export interface SetupOverview {
	status: 'pending' | 'done';
	step: SetupStep;
	folders: SetupFolderSuggestion[];
	downloadClient: SetupStackProgram | null;
	mediaServer: (SetupStackProgram & { automatic: boolean }) | null;
	connectedDownloadClients: string[];
	connectedMediaServers: string[];
	metadataConfigured: boolean;
}

export type SetupFolderError = 'forbidden' | 'not-writable' | 'overlap' | 'failed';

export interface SetupFolderResult {
	kind: SetupFolderKind;
	path: string;
	success: boolean;
	error?: SetupFolderError;
	/** Technical detail, shown under the friendly message. */
	detail?: string;
}

export type SetupCheckId =
	'folders' | 'downloads' | 'downloads-folder' | 'media-server' | 'metadata' | 'indexers';

export interface SetupCheck {
	id: SetupCheckId;
	status: 'ok' | 'warning' | 'error';
	/** Where to fix it: a step of the assistant, or a settings page. */
	step: SetupStep | 'indexers';
	/** Name or path the message is about. */
	subject?: string;
	detail?: string;
}

/** Why the installer's media server could not be set up on its own. */
export type SetupMediaServerError = 'not-ready' | 'already-configured' | 'failed';
