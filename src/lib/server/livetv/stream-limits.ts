import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { livetvAccounts, settings } from '#lib/server/db/schema.js';

export const DEFAULT_PLEX_STREAM_LIMIT = 2;
export const MAX_PLEX_STREAM_LIMIT = 255;

const ACCOUNT_LIMIT_KEY = 'livetv_hdhomerun_stream_limit:';

function isValidStreamLimit(value: number): boolean {
	return Number.isInteger(value) && value >= 1 && value <= MAX_PLEX_STREAM_LIMIT;
}

export function getPlexStreamLimit(accountId: string, providerLimit: number | null): number {
	const row = db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, `${ACCOUNT_LIMIT_KEY}${accountId}`))
		.get();
	const savedLimit = Number(row?.value);
	if (isValidStreamLimit(savedLimit)) return savedLimit;
	return providerLimit && isValidStreamLimit(providerLimit)
		? providerLimit
		: DEFAULT_PLEX_STREAM_LIMIT;
}

export function savePlexStreamLimit(accountId: string, limit: number): void {
	if (!isValidStreamLimit(limit)) throw new Error('Invalid simultaneous stream limit');
	const key = `${ACCOUNT_LIMIT_KEY}${accountId}`;
	const value = String(limit);
	db.insert(settings)
		.values({ key, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } })
		.run();
}

export function removePlexStreamLimit(accountId: string): void {
	db.delete(settings)
		.where(eq(settings.key, `${ACCOUNT_LIMIT_KEY}${accountId}`))
		.run();
}

export function getAdvertisedPlexStreamLimit(): number {
	const accounts = db
		.select({ id: livetvAccounts.id, playbackLimit: livetvAccounts.playbackLimit })
		.from(livetvAccounts)
		.where(eq(livetvAccounts.enabled, true))
		.all();
	return resolveAdvertisedPlexStreamLimit(
		accounts.map(({ id, playbackLimit }) => getPlexStreamLimit(id, playbackLimit))
	);
}

export function resolveAdvertisedPlexStreamLimit(limits: number[]): number {
	return limits.length ? Math.min(...limits) : DEFAULT_PLEX_STREAM_LIMIT;
}
