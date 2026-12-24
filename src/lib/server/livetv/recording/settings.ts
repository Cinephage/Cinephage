/** Where recordings go, and how much is added around a programme. */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { recordingSettingsSchema, type RecordingSettings } from '#lib/shared/recordings.js';

const SETTINGS_KEY = 'livetv_recording';

export function getRecordingSettings(): RecordingSettings {
	const row = db.select().from(settings).where(eq(settings.key, SETTINGS_KEY)).get();
	return recordingSettingsSchema.parse(JSON.parse(row?.value ?? '{}'));
}

export function setRecordingSettings(value: RecordingSettings): void {
	const row = { key: SETTINGS_KEY, value: JSON.stringify(value) };
	db.insert(settings)
		.values(row)
		.onConflictDoUpdate({ target: settings.key, set: { value: row.value } })
		.run();
}
