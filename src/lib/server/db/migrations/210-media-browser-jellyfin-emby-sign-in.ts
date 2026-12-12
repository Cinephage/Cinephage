import type { MigrationDefinition } from '../migration-helpers.js';

/**
 * Version 210: `media_browser_servers.jellyfin_sign_in`, `.emby_sign_in`.
 *
 * Same reasoning as migration 204's `plex_sign_in`: "sign in with Jellyfin/
 * Emby" is opt-in per server, chosen by the admin when adding or editing it.
 * Off by default, so configuring either server for library notifications
 * never silently opens a new way to sign in.
 */
export const migration_v210: MigrationDefinition = {
	version: 210,
	name: 'media_browser_jellyfin_emby_sign_in',
	apply: (sqlite) => {
		const columns = sqlite.prepare(`PRAGMA table_info("media_browser_servers")`).all() as Array<{
			name: string;
		}>;
		if (columns.length === 0) return;

		if (!columns.some((column) => column.name === 'jellyfin_sign_in')) {
			sqlite
				.prepare(
					`ALTER TABLE "media_browser_servers" ADD COLUMN "jellyfin_sign_in" integer NOT NULL DEFAULT 0`
				)
				.run();
		}
		if (!columns.some((column) => column.name === 'emby_sign_in')) {
			sqlite
				.prepare(
					`ALTER TABLE "media_browser_servers" ADD COLUMN "emby_sign_in" integer NOT NULL DEFAULT 0`
				)
				.run();
		}
	}
};
