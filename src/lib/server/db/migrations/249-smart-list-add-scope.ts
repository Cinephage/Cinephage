/**
 * Adds the list-level music add scope (`smart_lists.add_scope`) and the
 * music auto-add breakdown on refresh history (`albums_auto_added`,
 * `tracks_auto_added`).
 *
 * The scope used to live inside the music source config as `autoAddScope`
 * (track or album only). Music lists move that value into the column and the
 * key is dropped from the config JSON; the old default was track.
 */

import { columnExists, tableExists, type MigrationDefinition } from '../migration-helpers.js';

export const migration_v249: MigrationDefinition = {
	version: 249,
	name: 'smart_list_add_scope',
	apply: (sqlite) => {
		if (tableExists(sqlite, 'smart_lists') && !columnExists(sqlite, 'smart_lists', 'add_scope')) {
			sqlite.exec(
				'ALTER TABLE "smart_lists" ADD COLUMN "add_scope" text CHECK ("add_scope" IN (\'track\', \'album\', \'artist\'))'
			);
		}
		if (tableExists(sqlite, 'smart_list_refresh_history')) {
			if (!columnExists(sqlite, 'smart_list_refresh_history', 'albums_auto_added')) {
				sqlite.exec(
					'ALTER TABLE "smart_list_refresh_history" ADD COLUMN "albums_auto_added" integer DEFAULT 0'
				);
			}
			if (!columnExists(sqlite, 'smart_list_refresh_history', 'tracks_auto_added')) {
				sqlite.exec(
					'ALTER TABLE "smart_list_refresh_history" ADD COLUMN "tracks_auto_added" integer DEFAULT 0'
				);
			}
		}
		if (
			tableExists(sqlite, 'smart_lists') &&
			columnExists(sqlite, 'smart_lists', 'media_type') &&
			columnExists(sqlite, 'smart_lists', 'external_source_config') &&
			columnExists(sqlite, 'smart_lists', 'add_scope')
		) {
			const rows = sqlite
				.prepare(
					"SELECT id, external_source_config FROM smart_lists WHERE media_type = 'music' AND add_scope IS NULL"
				)
				.all() as Array<{ id: string; external_source_config: string | null }>;
			const update = sqlite.prepare(
				'UPDATE smart_lists SET add_scope = ?, external_source_config = ? WHERE id = ?'
			);
			for (const row of rows) {
				let config: Record<string, unknown> = {};
				try {
					const parsed = JSON.parse(row.external_source_config ?? '{}');
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
						config = parsed as Record<string, unknown>;
					}
				} catch {
					config = {};
				}
				const scope = config.autoAddScope === 'album' ? 'album' : 'track';
				delete config.autoAddScope;
				update.run(scope, JSON.stringify(config), row.id);
			}
		}
	}
};
