/**
 * Turns the Trakt and Plex watchlists of users into requests.
 *
 * A title added to a linked watchlist becomes a request of that user, with the
 * same quota, approval and duplicate rules as one made by hand. What was already
 * on the list when it was linked is left alone unless the user asks for it: a
 * list that grew over years would otherwise become hundreds of downloads.
 */

import { and, count, eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '#lib/server/db/index.js';
import {
	movies,
	series,
	user,
	watchlistAccounts,
	watchlistItems,
	type WatchlistAccountRecord
} from '#lib/server/db/schema.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { decryptCredential, encryptCredential } from '#lib/server/crypto/credentialsCrypto.js';
import { pendingChallenges } from '#lib/server/identity/pending.js';
import { plexPinService } from '#lib/server/identity/providers/plexPins.js';
import { fetchPlexAccount } from '#lib/server/identity/providers/plexTv.js';
import { fetchSeriesDetails } from '#lib/server/library/LibraryAddService.js';
import { getRequestService } from '#lib/server/requests/RequestService.js';
import { RequestError, type RequesterContext } from '#lib/server/requests/types.js';
import {
	getTraktApp,
	TraktClient,
	TraktError,
	type TraktTokens
} from '#lib/server/trakt/TraktClient.js';
import type {
	WatchlistIssue,
	WatchlistOutcome,
	WatchlistOverview,
	WatchlistProviderId,
	WatchlistSyncResult
} from '#lib/shared/watchlists.js';
import { getPlexTmdbId, getPlexWatchlist } from './plex-watchlist.js';
import { WatchlistAuthError, type WatchlistEntry } from './types.js';
import { hiddenLibrariesFor, isTmdbTitleHidden } from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'WatchlistService', logDomain: 'system' });

const TOKEN_PURPOSE = 'watchlist-token';
/** The rest waits for the next sync, so a long list does not start a flood of searches. */
const MAX_REQUESTS_PER_SYNC = 25;
/** Renewed this long before it ends. */
const TOKEN_MARGIN_MS = 60 * 60 * 1000;
/** How long the scheduled sync leaves an account alone after its token was refused. */
const REFUSED_PAUSE_MS = 24 * 60 * 60 * 1000;

export type WatchlistLinkStart = {
	handle: string;
	/** Where the user approves the link. */
	authUrl: string;
	expiresAt: number;
	/** Trakt only: the code to type there. */
	userCode?: string;
	pollSeconds: number;
};

export type WatchlistLinkOutcome = 'pending' | 'expired' | 'linked';

/** The admin removed the Trakt application the links were made with. */
class MissingSetupError extends Error {}

type Tokens = { accessToken: string; refreshToken: string | null; expiresAt: string | null };

export function sealTokens(accountId: string, tokens: Tokens) {
	const seal = (value: string) => encryptCredential(TOKEN_PURPOSE, accountId, value);
	return {
		accessToken: seal(tokens.accessToken),
		refreshToken: tokens.refreshToken ? seal(tokens.refreshToken) : null,
		tokenExpiresAt: tokens.expiresAt
	};
}

function openToken(accountId: string, value: string | null): string {
	const token =
		value && decryptCredential(TOKEN_PURPOSE, accountId, value, `watchlist:${accountId}`);
	if (!token) throw new WatchlistAuthError();
	return token;
}

export class WatchlistService {
	/** Syncs that are running: a second one of the same account joins the first. */
	private readonly running = new Map<string, Promise<WatchlistSyncResult>>();
	/** When the token of an account was last refused. */
	private readonly refused = new Map<string, number>();

	async overview(userId: string): Promise<WatchlistOverview> {
		const accounts = await db
			.select()
			.from(watchlistAccounts)
			.where(eq(watchlistAccounts.userId, userId))
			.orderBy(watchlistAccounts.createdAt);
		const outcomes = await db
			.select({
				accountId: watchlistItems.accountId,
				outcome: watchlistItems.outcome,
				total: count()
			})
			.from(watchlistItems)
			.where(
				inArray(
					watchlistItems.accountId,
					accounts.map(({ id }) => id)
				)
			)
			.groupBy(watchlistItems.accountId, watchlistItems.outcome);
		const total = (accountId: string, outcome: WatchlistOutcome) =>
			outcomes.find((row) => row.accountId === accountId && row.outcome === outcome)?.total ?? 0;

		return {
			accounts: accounts.map((account) => ({
				id: account.id,
				provider: account.provider,
				username: account.username,
				enabled: account.enabled,
				requestMovies: account.requestMovies,
				requestSeries: account.requestSeries,
				lastSyncedAt: account.lastSyncedAt,
				lastIssue: account.lastIssue,
				requestedCount: total(account.id, 'requested'),
				existingCount: total(account.id, 'existing')
			})),
			available: (await getTraktApp()) ? ['trakt', 'plex'] : ['plex']
		};
	}

	// ---------------------------------------------------------------------------
	// Linking
	// ---------------------------------------------------------------------------

	async startLink(provider: WatchlistProviderId, userId: string): Promise<WatchlistLinkStart> {
		const owner = { kind: 'watchlist', userId } as const;
		if (provider === 'plex') return { ...(await plexPinService.create(owner)), pollSeconds: 2 };

		const app = await getTraktApp();
		if (!app) throw new ValidationError('Trakt is not set up');
		const client = new TraktClient(app);
		const code = await client.requestDeviceCode();
		// Trakt refuses to answer more often than it asked for.
		let nextPollAt = 0;
		const { handle, expiresAt } = pendingChallenges.register<TraktTokens>({
			provider,
			owner,
			ttlMs: code.expiresInSeconds * 1000,
			poll: async () => {
				if (Date.now() < nextPollAt) return { status: 'pending' };
				nextPollAt = Date.now() + code.intervalSeconds * 1000;
				const result = await client.pollDeviceToken(code.deviceCode);
				if (result.status === 'pending') return { status: 'pending' };
				if (result.status === 'refused') return { status: 'expired' };
				return { status: 'ready', value: result.tokens };
			}
		});
		return {
			handle,
			authUrl: code.verificationUrl,
			userCode: code.userCode,
			expiresAt,
			pollSeconds: code.intervalSeconds
		};
	}

	async finishLink(
		provider: WatchlistProviderId,
		userId: string,
		handle: string
	): Promise<WatchlistLinkOutcome> {
		const owner = { kind: 'watchlist', userId } as const;
		if (provider === 'plex') {
			const poll = await plexPinService.poll(handle, owner);
			if (poll.outcome !== 'authorized') return poll.outcome;
			const account = await fetchPlexAccount(poll.authToken);
			if (!account) return 'expired';
			await this.saveAccount(userId, provider, account.username ?? account.title, {
				accessToken: poll.authToken,
				refreshToken: null,
				expiresAt: null
			});
			return 'linked';
		}

		const poll = await pendingChallenges.poll<TraktTokens>(handle, owner);
		if (poll.status !== 'ready') return poll.status;
		const client = await this.traktClient();
		const username = await client.getUsername(poll.value.accessToken).catch(() => null);
		await this.saveAccount(userId, provider, username, poll.value);
		return 'linked';
	}

	private async saveAccount(
		userId: string,
		provider: WatchlistProviderId,
		username: string | null,
		tokens: Tokens
	): Promise<void> {
		const mine = and(
			eq(watchlistAccounts.userId, userId),
			eq(watchlistAccounts.provider, provider)
		);
		const existing = await db.select().from(watchlistAccounts).where(mine).get();
		// The same account linked again goes on where it was.
		if (existing && existing.username === username) {
			await db
				.update(watchlistAccounts)
				.set({ ...sealTokens(existing.id, tokens), lastIssue: null })
				.where(eq(watchlistAccounts.id, existing.id));
			void this.sync(existing.id).catch(() => {});
			return;
		}

		if (existing) await db.delete(watchlistAccounts).where(mine);
		const id = randomUUID();
		await db
			.insert(watchlistAccounts)
			.values({ id, userId, provider, username, ...sealTokens(id, tokens) });
		// The first sync requests nothing, it only remembers what is on the list.
		await this.sync(id);
	}

	async update(
		userId: string,
		accountId: string,
		changes: {
			enabled?: boolean;
			requestMovies?: boolean;
			requestSeries?: boolean;
			/** Also request what was on the list before it was linked. */
			requestExisting?: true;
		}
	): Promise<void> {
		const account = await this.getOwned(userId, accountId);
		const { requestExisting, ...fields } = changes;
		if (Object.keys(fields).length > 0) {
			await db.update(watchlistAccounts).set(fields).where(eq(watchlistAccounts.id, account.id));
		}
		if (requestExisting) {
			await db
				.delete(watchlistItems)
				.where(
					and(eq(watchlistItems.accountId, account.id), eq(watchlistItems.outcome, 'existing'))
				);
		}
	}

	async unlink(userId: string, accountId: string): Promise<void> {
		const account = await this.getOwned(userId, accountId);
		await db.delete(watchlistAccounts).where(eq(watchlistAccounts.id, account.id));
		if (account.provider !== 'trakt') return;
		try {
			const client = await this.traktClient();
			await client.revoke(openToken(account.id, account.accessToken));
		} catch (error) {
			logger.debug({ err: error }, '[Watchlist] Trakt link not revoked');
		}
	}

	async syncOwned(userId: string, accountId: string): Promise<WatchlistSyncResult> {
		const account = await this.getOwned(userId, accountId);
		return this.sync(account.id);
	}

	private async getOwned(userId: string, accountId: string): Promise<WatchlistAccountRecord> {
		const account = await db
			.select()
			.from(watchlistAccounts)
			.where(and(eq(watchlistAccounts.id, accountId), eq(watchlistAccounts.userId, userId)))
			.get();
		if (!account) throw new NotFoundError('Watchlist', accountId);
		return account;
	}

	// ---------------------------------------------------------------------------
	// Sync
	// ---------------------------------------------------------------------------

	async syncAll(
		checkCancelled: () => void = () => {}
	): Promise<{ requested: number; errors: number }> {
		const accounts = await db
			.select({ id: watchlistAccounts.id })
			.from(watchlistAccounts)
			.where(eq(watchlistAccounts.enabled, true));
		const result = { requested: 0, errors: 0 };
		for (const { id } of accounts) {
			checkCancelled();
			// Tried again once a day and not given up for good: a service that refuses
			// everybody for an hour must not end every link. A sync by hand always tries.
			if (Date.now() - (this.refused.get(id) ?? -Infinity) < REFUSED_PAUSE_MS) continue;
			const { requested, issue } = await this.sync(id);
			result.requested += requested;
			if (issue === 'unavailable') result.errors += 1;
		}
		return result;
	}

	sync(accountId: string): Promise<WatchlistSyncResult> {
		const current = this.running.get(accountId);
		if (current) return current;
		const run = this.syncAccount(accountId)
			.then((result) => {
				if (result.issue === 'auth') this.refused.set(accountId, Date.now());
				else this.refused.delete(accountId);
				return result;
			})
			.finally(() => this.running.delete(accountId));
		this.running.set(accountId, run);
		return run;
	}

	private async getAccount(accountId: string): Promise<WatchlistAccountRecord | undefined> {
		return db.select().from(watchlistAccounts).where(eq(watchlistAccounts.id, accountId)).get();
	}

	private async syncAccount(accountId: string): Promise<WatchlistSyncResult> {
		const account = await this.getAccount(accountId);
		if (!account) return { requested: 0, issue: null };

		let token: string;
		let entries: WatchlistEntry[];
		try {
			token = await this.freshToken(account);
			entries = await this.fetchEntries(account.provider, token);
		} catch (error) {
			const issue = issueOf(error);
			logger.warn(
				{ err: error, accountId, provider: account.provider },
				'[Watchlist] Could not read a watchlist'
			);
			await this.finish(accountId, { lastIssue: issue });
			return { requested: 0, issue };
		}

		const handled = await this.forgetRemoved(accountId, entries);
		const waiting = entries.filter(({ key }) => !handled.has(key));

		if (!account.lastSyncedAt) {
			await this.remember(accountId, waiting, 'existing');
			await this.finish(accountId, { lastSyncedAt: new Date().toISOString(), lastIssue: null });
			return { requested: 0, issue: null };
		}

		const result = await this.requestTitles(account, token, waiting);
		await this.finish(accountId, {
			lastSyncedAt: new Date().toISOString(),
			lastIssue: result.issue
		});
		return result;
	}

	private async requestTitles(
		account: WatchlistAccountRecord,
		token: string,
		entries: WatchlistEntry[]
	): Promise<WatchlistSyncResult> {
		const result: WatchlistSyncResult = { requested: 0, issue: null };
		let moviesPaused = false;

		for (const entry of entries) {
			if (result.requested >= MAX_REQUESTS_PER_SYNC) break;
			if (moviesPaused && entry.mediaType === 'movie') continue;
			// Read again for each title: the account may be unlinked or switched off, and
			// its owner banned, while a long list is being requested.
			const now = await this.getAccount(account.id);
			if (!now || (account.enabled && !now.enabled)) break;
			if (!(entry.mediaType === 'movie' ? now.requestMovies : now.requestSeries)) continue;
			const requester = await this.requesterOf(account.userId);
			try {
				const outcome = await this.requestTitle(requester, account.provider, token, entry);
				if (!outcome) continue;
				if (outcome === 'requested') result.requested += 1;
				await this.remember(account.id, [entry], outcome);
			} catch (error) {
				const code = error instanceof RequestError ? error.code : null;
				if (code === 'requests_disabled' || code === 'requesting_disabled' || code === 'banned') {
					result.issue = 'requests_off';
					break;
				}
				if (code === 'movie_quota' || code === 'tv_quota') {
					result.issue = 'quota';
					// A shorter series may still fit; another movie does not.
					if (code === 'movie_quota') moviesPaused = true;
					continue;
				}
				// Tried again next time: one title must not hold up the others.
				logger.warn(
					{ err: error, accountId: account.id, title: entry.title },
					'[Watchlist] Could not request a title'
				);
				const issue = issueOf(error);
				if (issue === 'auth') {
					result.issue = issue;
					break;
				}
				result.issue ??= issue;
			}
		}
		return result;
	}

	/** Null: nothing can be asked for yet, look at the title again next time. */
	private async requestTitle(
		requester: RequesterContext,
		provider: WatchlistProviderId,
		token: string,
		entry: WatchlistEntry
	): Promise<WatchlistOutcome | null> {
		const tmdbId =
			entry.tmdbId ?? (provider === 'plex' ? await getPlexTmdbId(token, entry.key) : undefined);
		if (!tmdbId) return 'unmatched';

		if (isTmdbTitleHidden(entry.mediaType, tmdbId, hiddenLibrariesFor(requester))) return 'refused';

		const library = entry.mediaType === 'movie' ? movies : series;
		if (db.select({ id: library.id }).from(library).where(eq(library.tmdbId, tmdbId)).get()) {
			return 'present';
		}

		try {
			if (entry.mediaType === 'movie') {
				await getRequestService().create(requester, { mediaType: 'movie', tmdbId });
				return 'requested';
			}
			const { seasons } = await fetchSeriesDetails(tmdbId);
			const aired = (seasons ?? [])
				.filter(({ season_number, episode_count }) => season_number > 0 && episode_count)
				.map(({ season_number }) => season_number);
			if (aired.length === 0) return null;
			await getRequestService().create(requester, { mediaType: 'series', tmdbId, seasons: aired });
			return 'requested';
		} catch (error) {
			if (!(error instanceof RequestError)) throw error;
			switch (error.code) {
				case 'already_available':
				case 'already_in_library':
				case 'duplicate_request':
					return 'present';
				case 'blocked_media':
				case 'cooldown':
					return 'refused';
				default:
					throw error;
			}
		}
	}

	private async requesterOf(userId: string): Promise<RequesterContext> {
		const row = await db
			.select({ role: user.role, banned: user.banned })
			.from(user)
			.where(eq(user.id, userId))
			.get();
		return {
			id: userId,
			role: row?.role === 'admin' ? 'admin' : 'user',
			banned: Boolean(row?.banned)
		};
	}

	// ---------------------------------------------------------------------------
	// Services
	// ---------------------------------------------------------------------------

	private async traktClient(): Promise<TraktClient> {
		const app = await getTraktApp();
		if (!app) throw new MissingSetupError('Trakt is not set up');
		return new TraktClient(app);
	}

	private async freshToken(account: WatchlistAccountRecord): Promise<string> {
		const expiresAt = account.tokenExpiresAt ? Date.parse(account.tokenExpiresAt) : Infinity;
		if (expiresAt - Date.now() > TOKEN_MARGIN_MS) return openToken(account.id, account.accessToken);

		const client = await this.traktClient();
		const tokens = await client.refresh(openToken(account.id, account.refreshToken));
		if (!tokens) throw new WatchlistAuthError();
		// Kept before anything else can fail: the old refresh token is spent.
		await db
			.update(watchlistAccounts)
			.set(sealTokens(account.id, tokens))
			.where(eq(watchlistAccounts.id, account.id));
		return tokens.accessToken;
	}

	private async fetchEntries(
		provider: WatchlistProviderId,
		token: string
	): Promise<WatchlistEntry[]> {
		if (provider === 'plex') return getPlexWatchlist(token);
		const client = await this.traktClient();
		return (await client.getOwnWatchlist(token)).map(({ type, title }) => ({
			key: `${type}:${title.ids.trakt}`,
			mediaType: type === 'movie' ? 'movie' : 'series',
			title: title.title,
			year: title.year ?? undefined,
			tmdbId: title.ids.tmdb ?? undefined
		}));
	}

	// ---------------------------------------------------------------------------
	// What was done
	// ---------------------------------------------------------------------------

	/**
	 * Forgets the titles that left the list, so that adding one again asks for it
	 * again, and returns the keys of those still known. An empty list is not
	 * believed: a hiccup of the service would make every title look new next time.
	 */
	private async forgetRemoved(accountId: string, entries: WatchlistEntry[]): Promise<Set<string>> {
		const rows = await db
			.select({ key: watchlistItems.externalKey })
			.from(watchlistItems)
			.where(eq(watchlistItems.accountId, accountId));
		const known = new Set(rows.map(({ key }) => key));
		if (entries.length === 0) return known;
		const listed = new Set(entries.map(({ key }) => key));
		for (const key of known) {
			if (listed.has(key)) continue;
			known.delete(key);
			await db
				.delete(watchlistItems)
				.where(and(eq(watchlistItems.accountId, accountId), eq(watchlistItems.externalKey, key)));
		}
		return known;
	}

	private async remember(
		accountId: string,
		entries: WatchlistEntry[],
		outcome: WatchlistOutcome
	): Promise<void> {
		for (const { key, title } of entries) {
			await db
				.insert(watchlistItems)
				.values({ accountId, externalKey: key, title, outcome })
				.onConflictDoNothing();
		}
	}

	private async finish(
		accountId: string,
		changes: { lastSyncedAt?: string; lastIssue: WatchlistIssue | null }
	): Promise<void> {
		await db.update(watchlistAccounts).set(changes).where(eq(watchlistAccounts.id, accountId));
	}
}

function issueOf(error: unknown): WatchlistIssue {
	if (error instanceof MissingSetupError) return 'setup';
	if (error instanceof WatchlistAuthError) return 'auth';
	if (error instanceof TraktError && error.status === 401) return 'auth';
	return 'unavailable';
}

let instance: WatchlistService | null = null;

export function getWatchlistService(): WatchlistService {
	return (instance ??= new WatchlistService());
}
