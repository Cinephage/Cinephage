/**
 * Provider channel reconciliation.
 *
 * Every provider's syncChannels() writes the provider's channel list into
 * `livetv_channels`, keyed by (account_id, external_id). The list itself does
 * not arrive as a set: XStream asks for `get_live_streams` once per category
 * and concatenates the answers, so a stream the provider lists under two
 * categories arrives twice. With no record of the id it just inserted, the
 * second copy misses the lookup map and is inserted again - which
 * `idx_livetv_channels_unique` refuses, aborting the sync mid-loop with the
 * channels inserted so far still on disk, the account marked failed, and no
 * stale-channel cleanup or EPG pass (#721).
 *
 * This is the one place that reconciles a provider's channel list: it dedupes
 * by external id (last occurrence wins, so a stream listed twice ends up in
 * the category it was last seen in) and records every id it inserts, so the
 * insert path cannot collide with itself. A provider owns only what is
 * specific to it - the columns each row carries, and which channels are stale.
 */

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { livetvChannels } from '#lib/server/db/schema.js';
import type { LiveTvProviderType } from '#lib/types/livetv.js';

type ChannelInsertValues = typeof livetvChannels.$inferInsert;

/**
 * One channel row from a provider, minus the columns this module owns
 * (id/account/provider/timestamps).
 */
export type ProviderChannelRow = Omit<
	ChannelInsertValues,
	'id' | 'accountId' | 'providerType' | 'createdAt' | 'updatedAt'
> & { externalId: string };

export interface ChannelReconcileCounts {
	added: number;
	updated: number;
	/** Distinct provider ids in this sync, i.e. the rows the account now has. */
	total: number;
}

/**
 * Insert or update one provider account's channel rows.
 *
 * Idempotent: running it twice over the same list produces one row per
 * external id, and the second run reports those rows as updated.
 */
export async function reconcileProviderChannels(options: {
	accountId: string;
	providerType: LiveTvProviderType;
	rows: ProviderChannelRow[];
}): Promise<ChannelReconcileCounts> {
	const { accountId, providerType, rows } = options;

	// Last occurrence wins: the same provider id can arrive twice (a stream in
	// two categories) and the later copy is the one that carries the category
	// the provider most recently reported.
	const byExternalId = new Map<string, ProviderChannelRow>();
	for (const row of rows) {
		byExternalId.set(row.externalId, row);
	}

	const existing = await db
		.select({ id: livetvChannels.id, externalId: livetvChannels.externalId })
		.from(livetvChannels)
		.where(eq(livetvChannels.accountId, accountId));

	const idByExternalId = new Map(existing.map((row) => [row.externalId, row.id]));

	let added = 0;
	let updated = 0;

	for (const row of byExternalId.values()) {
		const now = new Date().toISOString();
		const existingId = idByExternalId.get(row.externalId);
		const { externalId, ...values } = row;

		if (existingId) {
			await db
				.update(livetvChannels)
				.set({ ...values, updatedAt: now })
				.where(eq(livetvChannels.id, existingId));
			updated++;
		} else {
			const id = randomUUID();
			await db.insert(livetvChannels).values({
				...row,
				id,
				accountId,
				providerType,
				createdAt: now,
				updatedAt: now
			});
			// The map write is the fix: a provider id that appears again later in
			// this same run takes the update path instead of a second insert.
			idByExternalId.set(externalId, id);
			added++;
		}
	}

	return { added, updated, total: byExternalId.size };
}
