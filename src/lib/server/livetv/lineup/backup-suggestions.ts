/** Finds a lineup channel again among the other channels, to propose as its backup. */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { livetvAccounts } from '#lib/server/db/schema.js';
import { normalizeLiveTvChannelName } from '#lib/livetv/channel-name-normalizer.js';
import type { CachedChannel } from '#lib/types/livetv.js';
import { getLiveTvChannelService } from '../LiveTvChannelService.js';
import { channelLineupService } from './ChannelLineupService.js';

const MAX_SUGGESTIONS = 5;

/** Country in front of a name: "FR| TF1", "|FR| TF1", "[FR] TF1", "FR: TF1", "FR - TF1". */
const COUNTRY_PREFIX = /^[\s|[(]*([A-Z]{2})(?:\s*[|\])]+[\s:-]*|\s*:\s*|\s+-\s+)(?=\S)/;

/** What a channel is called and where, without what tells one stream of it from another. */
function identify(channel: CachedChannel): { name: string; key: string; country?: string } {
	const prefix = channel.name.match(COUNTRY_PREFIX);
	const country = prefix?.[1] ?? channel.cinephageLive?.countryCode;
	const name = normalizeLiveTvChannelName(channel.name.slice(prefix?.[0].length ?? 0));
	return {
		name,
		key: name
			.normalize('NFKD')
			.toLowerCase()
			.replace(/[\u0300-\u036f]/g, '')
			.replace(/[^\p{L}\p{M}\p{N}+]+/gu, ''),
		country: country === 'UK' ? 'GB' : country
	};
}

/**
 * The part of a name that leaves the fewest others to compare. Without accents
 * when it can be: the database only ignores case in ASCII.
 */
function searchPart(name: string): string {
	const parts = name.match(/[a-z0-9]{2,}/gi) ?? name.match(/[\p{L}\p{N}]+/gu) ?? [''];
	return parts.reduce((longest, part) => (part.length > longest.length ? part : longest));
}

/**
 * Channels with the name of the lineup item that are not among its sources
 * yet, the likeliest to help first. Null when there is no such item.
 */
export async function suggestBackups(lineupItemId: string): Promise<CachedChannel[] | null> {
	const item = await channelLineupService.getChannelById(lineupItemId);
	if (!item) return null;

	const { channel } = item;
	const wanted = identify(channel);
	if (!wanted.key) return [];

	const accounts = await db
		.select({ id: livetvAccounts.id })
		.from(livetvAccounts)
		.where(eq(livetvAccounts.enabled, true));
	if (accounts.length === 0) return [];

	const backups = await channelLineupService.getBackups(lineupItemId);
	const known = new Set([channel.id, ...backups.map((backup) => backup.channelId)]);

	const { items } = await getLiveTvChannelService().getChannels({
		accountIds: accounts.map(({ id }) => id),
		search: searchPart(wanted.name),
		pageSize: Number.MAX_SAFE_INTEGER
	});

	const found = items.flatMap((candidate) => {
		if (known.has(candidate.id)) return [];
		const { key, country } = identify(candidate);
		if (key !== wanted.key) return [];
		const bothKnown = country && wanted.country;
		if (bothKnown && country !== wanted.country) return [];
		// Another account does not fail together with this one.
		const rank = (candidate.accountId === channel.accountId ? 2 : 0) + (bothKnown ? 0 : 1);
		return [{ candidate, rank }];
	});
	return found
		.sort((a, b) => a.rank - b.rank)
		.slice(0, MAX_SUGGESTIONS)
		.map(({ candidate }) => candidate);
}
