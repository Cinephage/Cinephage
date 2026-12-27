/**
 * The weekly install telemetry: what is sent, and what the administrator is
 * shown before agreeing to it.
 */

export type InstallKind = 'docker' | 'unraid' | 'proxmox' | 'other';
export type InstallAge = '0-1w' | '1-4w' | '1-6m' | '6m+';

/** Everything that leaves the install. Adding a field needs a new consent. */
export interface InstallCountPayload {
	version: string;
	install: InstallKind;
	age: InstallAge;
	/**
	 * Only present after the administrator separately turns on the
	 * installation ID. It is generated locally and is not the Cinephage
	 * Network install ID.
	 */
	install_id?: string;
}

export interface InstallCountStatus {
	/** Null until an administrator answered; nothing is sent before a yes. */
	enabled: boolean | null;
	/** What the next message would contain. */
	payload: InstallCountPayload;
	lastSentAt: string | null;
	/** The random installation ID switch, separate from the count consent. */
	idEnabled: boolean;
}
