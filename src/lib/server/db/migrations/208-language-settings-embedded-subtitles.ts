import type Database from 'better-sqlite3';
import type { MigrationDefinition } from '../migration-helpers.js';
import { ensureColumn } from '../migration-helpers.js';

/**
 * Version 208: extract embedded subtitle tracks before searching providers.
 *
 * Adds language_settings.extract_embedded_text_subtitles and
 * extract_embedded_image_subtitles (booleans, NOT NULL, default 0). A video
 * that carries a full subtitle track in a wanted language can have it
 * written out as a sidecar, timed exactly against that video, instead of
 * downloading one from a provider. Image tracks (Blu-ray PGS) need OCR, so
 * they have their own switch. Both are off so existing instances keep their
 * behaviour.
 */
export const migration_v208: MigrationDefinition = {
	version: 208,
	name: 'language_settings_embedded_subtitles',
	apply: (sqlite: Database.Database) => {
		ensureColumn(
			sqlite,
			'language_settings',
			'extract_embedded_text_subtitles',
			'"extract_embedded_text_subtitles" integer DEFAULT 0 NOT NULL'
		);
		ensureColumn(
			sqlite,
			'language_settings',
			'extract_embedded_image_subtitles',
			'"extract_embedded_image_subtitles" integer DEFAULT 0 NOT NULL'
		);
	}
};
