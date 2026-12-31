/**
 * Where the administrator is in the setup assistant.
 *
 * The row is written when the first account is created. An install that existed
 * before the assistant has no row and counts as done, so it never sees it.
 */

import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { SETUP_STEPS, type SetupStep } from '#lib/setup/types.js';

const SETUP_ASSISTANT_KEY = 'setup_assistant';

export const setupStateSchema = z.object({
	status: z.enum(['pending', 'done']),
	step: z.enum(SETUP_STEPS)
});

export interface SetupState {
	status: 'pending' | 'done';
	step: SetupStep;
}

export async function getSetupState(): Promise<SetupState> {
	const row = await db.query.settings.findFirst({ where: eq(settings.key, SETUP_ASSISTANT_KEY) });
	if (row) {
		try {
			return setupStateSchema.parse(JSON.parse(row.value));
		} catch {
			// An unreadable row must not trap anyone in the assistant.
		}
	}
	return { status: 'done', step: 'folders' };
}

export async function saveSetupState(state: SetupState): Promise<void> {
	const value = JSON.stringify(state);
	await db
		.insert(settings)
		.values({ key: SETUP_ASSISTANT_KEY, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } });
}

/** Called when the first account of an install is created. */
export async function startSetupAssistant(): Promise<void> {
	await saveSetupState({ status: 'pending', step: 'folders' });
}
