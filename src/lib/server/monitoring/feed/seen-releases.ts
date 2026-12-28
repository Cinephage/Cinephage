/**
 * Which releases of an indexer the feed has dealt with, kept in
 * monitoring_settings under one key per indexer. Only fingerprints are stored: a
 * GUID can be a download URL with an API key in it.
 */

import { createHash } from 'node:crypto';
import { eq, inArray, like } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { monitoringSettings } from '#lib/server/db/schema.js';

const KEY_PREFIX = 'release_feed_seen_';

/** Some pages of an indexer, so that a few deleted releases leave no gap. */
export const MAX_SEEN_RELEASES = 300;

export function fingerprint(guid: string): string {
	return createHash('sha256').update(guid).digest('base64url').slice(0, 16);
}

/** Fingerprints, newest first; undefined for an indexer the feed has not read yet. */
export async function getSeenReleases(indexerId: string): Promise<string[] | undefined> {
	const row = await db
		.select({ value: monitoringSettings.value })
		.from(monitoringSettings)
		.where(eq(monitoringSettings.key, KEY_PREFIX + indexerId))
		.get();
	if (!row) return undefined;
	try {
		const fingerprints: unknown = JSON.parse(row.value);
		return Array.isArray(fingerprints) ? fingerprints.map(String) : undefined;
	} catch {
		return undefined;
	}
}

export async function rememberReleases(indexerId: string, fingerprints: string[]): Promise<void> {
	const value = JSON.stringify(fingerprints);
	await db
		.insert(monitoringSettings)
		.values({ key: KEY_PREFIX + indexerId, value })
		.onConflictDoUpdate({ target: monitoringSettings.key, set: { value } });
}

/** Forget what belongs to indexers that no longer exist. */
export async function forgetOtherIndexers(existingIndexerIds: string[]): Promise<void> {
	const existing = new Set(existingIndexerIds.map((id) => KEY_PREFIX + id));
	const rows = await db
		.select({ key: monitoringSettings.key })
		.from(monitoringSettings)
		.where(like(monitoringSettings.key, `${KEY_PREFIX}%`));
	const stale = rows
		.map(({ key }) => key)
		// An underscore stands for any character in LIKE.
		.filter((key) => key.startsWith(KEY_PREFIX) && !existing.has(key));
	if (stale.length === 0) return;
	await db.delete(monitoringSettings).where(inArray(monitoringSettings.key, stale));
}
