/** Guide settings read by both the scheduler and the sync itself. */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';

export const EPG_RETENTION_HOURS_KEY = 'epg_retention_hours';
export const DEFAULT_EPG_RETENTION_HOURS = 48;

/** How long ended programmes are kept, in hours. */
export function getEpgRetentionHours(): number {
	try {
		const row = db.select().from(settings).where(eq(settings.key, EPG_RETENTION_HOURS_KEY)).get();
		const hours = Number.parseInt(row?.value ?? '', 10);
		return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_EPG_RETENTION_HOURS;
	} catch {
		return DEFAULT_EPG_RETENTION_HOURS;
	}
}
