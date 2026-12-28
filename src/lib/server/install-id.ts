/**
 * The per-install random ID.
 *
 * Created the first time the server initializes, before any account exists,
 * and kept for the life of the install. Telemetry may be off; the ID still
 * exists locally and is only sent while telemetry is on.
 */

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';

const INSTALL_ID_KEY = 'installation_id';
const LEGACY_INSTALL_COUNT_KEY = 'install_count_id';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseInstallId(raw: string | null | undefined): string | null {
	if (!raw || !UUID_PATTERN.test(raw.trim())) return null;
	return raw.trim().toLowerCase();
}

async function readSetting(key: string): Promise<string | null> {
	const row = await db.query.settings.findFirst({ where: eq(settings.key, key) });
	return row?.value ?? null;
}

async function writeSetting(key: string, value: string): Promise<void> {
	await db
		.insert(settings)
		.values({ key, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } });
}

async function deleteSetting(key: string): Promise<void> {
	await db.delete(settings).where(eq(settings.key, key));
}

/** Read the install ID without creating one. */
export async function getInstallId(): Promise<string | null> {
	const current = parseInstallId(await readSetting(INSTALL_ID_KEY));
	if (current) return current;
	// Earlier development builds kept the same ID under the telemetry key.
	const legacy = parseInstallId(await readSetting(LEGACY_INSTALL_COUNT_KEY));
	if (!legacy) return null;
	await writeSetting(INSTALL_ID_KEY, legacy);
	await deleteSetting(LEGACY_INSTALL_COUNT_KEY);
	return legacy;
}

/** Return this install's ID, minting it the first time it is needed. */
export async function ensureInstallId(): Promise<string> {
	const existing = await getInstallId();
	if (existing) return existing;
	const id = randomUUID();
	await writeSetting(INSTALL_ID_KEY, id);
	return id;
}
