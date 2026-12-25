/**
 * Media server account linking.
 *
 * Links a Cinephage account to its Jellyfin account through Quick Connect
 * pairing (or an admin-mediated assignment as fallback when a server has
 * Quick Connect disabled). The link is an identity mapping only:
 * serverUserId plus a username snapshot. The per-user access token that
 * the Quick Connect exchange returns is read for identity and discarded -
 * no user credentials are ever stored.
 *
 * Pairing secrets stay entirely server-side: the client only ever sees the
 * short-lived numeric code and polls this app, so only the initiating
 * Cinephage session can complete the exchange.
 */

import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { mediaBrowserServers, userMediaServerLinks } from '#lib/server/db/schema.js';
import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/MediaBrowserManager.js';
import type { MediaBrowserServerRecord } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { listPlexServerUsers } from './plexUserDirectory.js';
import type { PlexAccount } from '#lib/server/identity/providers/plexTv.js';
import {
	authenticateJellyfinUser,
	isQuickConnectEnabled as providerQuickConnectEnabled,
	jellyfinRequest as providerJellyfinRequest,
	pollQuickConnect,
	startQuickConnect,
	QUICK_CONNECT_TTL_MS
} from '#lib/server/identity/providers/jellyfin.js';
import { pendingChallenges } from '#lib/server/identity/pending.js';

const logger = createChildLogger({ module: 'MediaServerLink', logDomain: 'auth' });

/** Device identity for pairing calls; distinct from the notifier's device. */
type LinkPairingValue = { link: LinkRecord } | { conflict: string };

/**
 * Server types whose user directory can be enumerated (bulk import). Plex
 * rosters come from plex.tv via plexUserDirectory; Jellyfin/Emby share the
 * same /Users response shape.
 */
const SERVER_TYPES_WITH_USER_DIRECTORY: ReadonlySet<string> = new Set(['jellyfin', 'plex', 'emby']);

/**
 * Server types that can be linked by verifying a username/password against
 * the server itself (admin assignment, avatar fetch, and - for Emby, which
 * has no Quick Connect - self-service password linking).
 */
const PASSWORD_LINKABLE_SERVER_TYPES: ReadonlySet<string> = new Set(['jellyfin', 'emby']);

export function serverTypeSupportsUserDirectory(serverType: string): boolean {
	return SERVER_TYPES_WITH_USER_DIRECTORY.has(serverType);
}

export type LinkRecord = {
	serverId: string;
	serverName: string;
	serverType: string;
	serverUserId: string;
	serverUsername: string;
	linkedAt: string | null;
};

export type LinkableServer = {
	id: string;
	name: string;
	quickConnectEnabled: boolean;
};

export type ServerUserOption = {
	id: string;
	name: string;
	isAdministrator: boolean;
	isDisabled: boolean;
	/** Account email when the server exposes one (Plex); null otherwise. */
	email?: string | null;
};

/** A Plex server the account can currently reach, per the owner's roster. */
export type PlexServerAccess = {
	serverId: string;
	serverName: string;
	serverUsername: string;
};

export type PlexAccessResult =
	{ outcome: 'ok'; servers: PlexServerAccess[] } | { outcome: 'server-error' };

export type PlexLinkResult =
	| { outcome: 'linked'; links: LinkRecord[] }
	| { outcome: 'no-access' }
	| { outcome: 'conflict'; message: string }
	| { outcome: 'server-error' };

export type ImportableServer = {
	id: string;
	name: string;
	serverType: string;
};

export type PairingInitiateResult =
	| { outcome: 'initiated'; code: string; expiresAt: number }
	| { outcome: 'already-linked'; link: LinkRecord }
	| { outcome: 'quick-connect-disabled' }
	| { outcome: 'no-server' }
	| { outcome: 'server-error'; message: string };

export type PairingStatusResult =
	| { outcome: 'pending' }
	| { outcome: 'linked'; link: LinkRecord }
	| { outcome: 'expired' }
	| { outcome: 'no-pairing' }
	| { outcome: 'conflict'; message: string }
	| { outcome: 'server-error'; message: string };

export type AdminLinkResult =
	| { outcome: 'linked'; link: LinkRecord }
	| { outcome: 'no-server' }
	| { outcome: 'unknown-server-user' }
	| { outcome: 'conflict'; message: string };

export type PasswordLinkResult =
	| { outcome: 'linked'; link: LinkRecord }
	| { outcome: 'no-server' }
	| { outcome: 'already-linked'; link: LinkRecord }
	| { outcome: 'invalid-credentials' }
	| { outcome: 'conflict'; message: string }
	| { outcome: 'server-error'; message: string };

class MediaServerLinkService {
	/**
	 * Server for Quick Connect pairing - Jellyfin only (Emby has no
	 * equivalent at all). Not gated on jellyfinSignIn: that toggle controls
	 * whether this server is offered as a sign-in *method*, not whether a
	 * user may link their own account to it - same reasoning as
	 * getAdminLinkableServers below.
	 */
	private async getQuickConnectServer(serverId: string): Promise<MediaBrowserServerRecord | null> {
		const server = await getMediaBrowserManager().getServerRecord(serverId);
		if (!server || !server.enabled || server.serverType !== 'jellyfin') {
			return null;
		}
		return server;
	}

	/** Server for operations that work the same against Jellyfin or Emby. */
	private async getPasswordLinkableServer(
		serverId: string
	): Promise<MediaBrowserServerRecord | null> {
		const server = await getMediaBrowserManager().getServerRecord(serverId);
		if (!server || !server.enabled || !PASSWORD_LINKABLE_SERVER_TYPES.has(server.serverType)) {
			return null;
		}
		return server;
	}

	/** Server record for user-directory operations (roster listing, import). */
	private async getUserDirectoryServer(serverId: string): Promise<MediaBrowserServerRecord | null> {
		const server = await getMediaBrowserManager().getServerRecord(serverId);
		if (!server || !server.enabled || !serverTypeSupportsUserDirectory(server.serverType)) {
			return null;
		}
		return server;
	}

	private async jellyfinRequest(
		server: MediaBrowserServerRecord,
		path: string,
		init: RequestInit = {}
	): Promise<Response> {
		// One HTTP implementation for identity and linking: headers, device id and
		// timeout live in identity/providers/jellyfin.ts.
		return providerJellyfinRequest(server, path, init);
	}

	private static pairingKey(userId: string, serverId: string): string {
		return `${userId}:${serverId}`;
	}

	async getLinkableServers(): Promise<LinkableServer[]> {
		const manager = getMediaBrowserManager();
		const servers = (await manager.getServers()).filter(
			(server) => server.enabled && server.serverType === 'jellyfin'
		);

		return Promise.all(
			servers.map(async (server) => {
				const record = await manager.getServerRecord(server.id);
				let quickConnectEnabled = false;
				if (record) {
					quickConnectEnabled = await this.isQuickConnectEnabled(record);
				}
				return { id: server.id, name: server.name, quickConnectEnabled };
			})
		);
	}

	/**
	 * Servers the admin-mediated picker can assign a user to: Jellyfin and
	 * Emby, since adminLink only needs a /Users roster, not Quick Connect.
	 * quickConnectEnabled is always false for Emby (no such capability).
	 */
	async getAdminLinkableServers(): Promise<LinkableServer[]> {
		const manager = getMediaBrowserManager();
		const servers = (await manager.getServers()).filter(
			(server) => server.enabled && PASSWORD_LINKABLE_SERVER_TYPES.has(server.serverType)
		);

		return Promise.all(
			servers.map(async (server) => {
				if (server.serverType !== 'jellyfin') {
					return { id: server.id, name: server.name, quickConnectEnabled: false };
				}
				const record = await manager.getServerRecord(server.id);
				const quickConnectEnabled = record ? await this.isQuickConnectEnabled(record) : false;
				return { id: server.id, name: server.name, quickConnectEnabled };
			})
		);
	}

	/**
	 * Enabled Emby servers self-service password linking should offer. Not
	 * gated on embySignIn - see getQuickConnectServer's doc comment.
	 */
	async getPasswordLinkableServers(): Promise<Array<{ id: string; name: string }>> {
		const servers = (await getMediaBrowserManager().getServers()).filter(
			(server) => server.enabled && server.serverType === 'emby'
		);
		return servers.map((server) => ({ id: server.id, name: server.name }));
	}

	/**
	 * Self-service Emby link: verify the given credentials against the server
	 * and, if valid, link the resulting identity. The password is used only
	 * for that one request and never stored - same policy as Quick Connect's
	 * discarded access token.
	 */
	async linkByPassword(
		userId: string,
		serverId: string,
		username: string,
		password: string
	): Promise<PasswordLinkResult> {
		const server = await this.getPasswordLinkableServer(serverId);
		if (!server || server.serverType !== 'emby') {
			return { outcome: 'no-server' };
		}

		const links = await this.getLinks(userId);
		const existing = links.find((link) => link.serverId === serverId);
		if (existing) {
			return { outcome: 'already-linked', link: existing };
		}

		let identity: { userId: string; name: string } | null;
		try {
			identity = await authenticateJellyfinUser(server, username, password);
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Authentication failed';
			logger.error({ err: error, serverId }, '[MediaServerLink] password link error');
			return { outcome: 'server-error', message };
		}
		if (!identity) {
			return { outcome: 'invalid-credentials' };
		}

		const inserted = await this.insertLink(userId, serverId, identity.userId, identity.name);
		if ('conflict' in inserted) {
			return {
				outcome: 'conflict',
				message:
					inserted.conflict === 'server-account-linked-elsewhere'
						? 'This account is already linked to another user.'
						: 'Could not save the link.'
			};
		}

		logger.info(
			{ userId, serverId, serverUserId: identity.userId },
			'[MediaServerLink] Linked account via password'
		);
		return { outcome: 'linked', link: inserted };
	}

	/** Enabled servers whose user directory can be bulk-imported. */
	async getImportableServers(): Promise<ImportableServer[]> {
		const servers = await getMediaBrowserManager().getServers();
		return servers
			.filter((server) => server.enabled && serverTypeSupportsUserDirectory(server.serverType))
			.map((server) => ({ id: server.id, name: server.name, serverType: server.serverType }));
	}

	/** Enabled Plex servers the admin opted into "Sign in with Plex" for. */
	private async getPlexSignInServers() {
		return (await getMediaBrowserManager().getServers()).filter(
			(server) => server.enabled && server.serverType === 'plex' && server.plexSignIn
		);
	}

	/**
	 * Plex sign-in servers this plex.tv account currently has access to.
	 * Re-reads each server's roster from plex.tv every time, so a share
	 * revoked on Plex stops working here immediately. server-error only
	 * when no roster could be read at all. Servers without Plex sign-in
	 * turned on are never consulted.
	 */
	async findPlexAccess(plexAccountId: string): Promise<PlexAccessResult> {
		const servers = await this.getPlexSignInServers();

		const access: PlexServerAccess[] = [];
		let readable = 0;
		for (const server of servers) {
			const roster = await this.listServerUsers(server.id);
			if (!roster) continue;
			readable++;
			const entry = roster.find((candidate) => candidate.id === plexAccountId);
			if (entry && !entry.isDisabled) {
				access.push({ serverId: server.id, serverName: server.name, serverUsername: entry.name });
			}
		}

		if (servers.length > 0 && readable === 0) {
			return { outcome: 'server-error' };
		}
		return { outcome: 'ok', servers: access };
	}

	/** Whether Plex sign-in is turned on for any enabled Plex server (gates the Plex UI). */
	async hasPlexSignInServer(): Promise<boolean> {
		return (await this.getPlexSignInServers()).length > 0;
	}

	/** Local accounts linked to this plex.tv account on any of the given servers. */
	async findUsersLinkedToServerAccount(
		serverIds: string[],
		serverUserId: string
	): Promise<string[]> {
		if (serverIds.length === 0) return [];
		const rows = await db
			.select({ userId: userMediaServerLinks.userId, serverId: userMediaServerLinks.serverId })
			.from(userMediaServerLinks)
			.where(eq(userMediaServerLinks.serverUserId, serverUserId));
		const wanted = new Set(serverIds);
		return [...new Set(rows.filter((row) => wanted.has(row.serverId)).map((row) => row.userId))];
	}

	/**
	 * Self-service Plex link: attach the plex.tv account behind a freshly
	 * approved PIN to this Cinephage user on every Plex server it can reach.
	 */
	async linkPlexAccount(userId: string, account: PlexAccount): Promise<PlexLinkResult> {
		const access = await this.findPlexAccess(account.id);
		if (access.outcome !== 'ok') return access;
		if (access.servers.length === 0) return { outcome: 'no-access' };

		const existing = await this.getLinks(userId);
		for (const server of access.servers) {
			const own = existing.find((link) => link.serverId === server.serverId);
			if (own && own.serverUserId !== account.id) {
				return {
					outcome: 'conflict',
					message: `Already linked to another Plex account on ${server.serverName}. Unlink it first.`
				};
			}
		}

		const links: LinkRecord[] = [];
		for (const server of access.servers) {
			const inserted = await this.insertLink(
				userId,
				server.serverId,
				account.id,
				server.serverUsername
			);
			if ('conflict' in inserted) {
				return {
					outcome: 'conflict',
					message:
						inserted.conflict === 'server-account-linked-elsewhere'
							? 'This Plex account is already linked to another user.'
							: 'Could not save the link.'
				};
			}
			links.push(inserted);
		}

		logger.info(
			{ userId, serverIds: links.map((link) => link.serverId) },
			'[MediaServerLink] Linked Plex account via Plex sign-in'
		);
		return { outcome: 'linked', links };
	}

	async isQuickConnectEnabled(server: MediaBrowserServerRecord): Promise<boolean> {
		return providerQuickConnectEnabled(server);
	}

	async getLinks(userId: string): Promise<LinkRecord[]> {
		const rows = await db
			.select({
				serverId: userMediaServerLinks.serverId,
				serverUserId: userMediaServerLinks.serverUserId,
				serverUsername: userMediaServerLinks.serverUsername,
				linkedAt: userMediaServerLinks.linkedAt,
				serverName: mediaBrowserServers.name,
				serverType: mediaBrowserServers.serverType
			})
			.from(userMediaServerLinks)
			.innerJoin(mediaBrowserServers, eq(userMediaServerLinks.serverId, mediaBrowserServers.id))
			.where(eq(userMediaServerLinks.userId, userId));

		return rows.map((row) => ({
			serverId: row.serverId,
			serverName: row.serverName,
			serverType: row.serverType,
			serverUserId: row.serverUserId,
			serverUsername: row.serverUsername,
			linkedAt: row.linkedAt
		}));
	}

	private async insertLink(
		userId: string,
		serverId: string,
		serverUserId: string,
		serverUsername: string
	): Promise<LinkRecord | { conflict: string }> {
		const [existingAccount] = await db
			.select({ userId: userMediaServerLinks.userId })
			.from(userMediaServerLinks)
			.where(
				and(
					eq(userMediaServerLinks.serverId, serverId),
					eq(userMediaServerLinks.serverUserId, serverUserId)
				)
			)
			.limit(1);
		if (existingAccount && existingAccount.userId !== userId) {
			return { conflict: 'server-account-linked-elsewhere' };
		}

		const [existingOwn] = await db
			.select({ serverUserId: userMediaServerLinks.serverUserId })
			.from(userMediaServerLinks)
			.where(
				and(eq(userMediaServerLinks.userId, userId), eq(userMediaServerLinks.serverId, serverId))
			)
			.limit(1);
		if (existingOwn) {
			// Refresh the snapshot in place (re-pairing the same account).
			await db
				.update(userMediaServerLinks)
				.set({ serverUsername, linkedAt: new Date().toISOString() })
				.where(
					and(eq(userMediaServerLinks.userId, userId), eq(userMediaServerLinks.serverId, serverId))
				);
		} else {
			await db.insert(userMediaServerLinks).values({
				userId,
				serverId,
				serverUserId,
				serverUsername
			});
		}

		const links = await this.getLinks(userId);
		return links.find((link) => link.serverId === serverId) ?? { conflict: 'insert-failed' };
	}

	/**
	 * Start a Quick Connect pairing for the given Cinephage user. The secret
	 * never leaves this process; only the numeric code is returned.
	 */
	async initiatePairing(userId: string, serverId: string): Promise<PairingInitiateResult> {
		const server = await this.getQuickConnectServer(serverId);
		if (!server) {
			return { outcome: 'no-server' };
		}

		const links = await this.getLinks(userId);
		if (links.some((link) => link.serverId === serverId)) {
			return { outcome: 'already-linked', link: links.find((l) => l.serverId === serverId)! };
		}

		if (!(await this.isQuickConnectEnabled(server))) {
			return { outcome: 'quick-connect-disabled' };
		}

		try {
			const { code, secret } = await startQuickConnect(server);
			const expiresAt = Date.now() + QUICK_CONNECT_TTL_MS;
			// The route polls by (userId, serverId), so the challenge is registered
			// under that key instead of an opaque handle.
			pendingChallenges.register<LinkPairingValue>({
				provider: 'jellyfin',
				owner: { kind: 'link', userId },
				handle: MediaServerLinkService.pairingKey(userId, serverId),
				ttlMs: QUICK_CONNECT_TTL_MS,
				poll: async () => {
					const polled = await pollQuickConnect(server, secret);
					if (polled.status === 'pending') return { status: 'pending' };
					if (polled.status === 'expired') return { status: 'expired' };

					const inserted = await this.insertLink(
						userId,
						serverId,
						polled.value.serverUserId,
						polled.value.username
					);
					if ('conflict' in inserted) {
						return { status: 'ready', value: { conflict: inserted.conflict } };
					}
					logger.info(
						{ userId, serverId, serverUserId: polled.value.serverUserId },
						'[MediaServerLink] Linked account via Quick Connect'
					);
					return { status: 'ready', value: { link: inserted } };
				}
			});
			return { outcome: 'initiated', code, expiresAt };
		} catch (error) {
			const message = error instanceof Error ? error.message : 'QuickConnect initiate failed';
			logger.error({ err: error, serverId }, '[MediaServerLink] initiate error');
			return { outcome: 'server-error', message };
		}
	}

	/**
	 * Poll a pending pairing; when the server reports the code authorized, the
	 * shared challenge's poll exchanges it, reads the identity, DISCARDS the
	 * access token, and writes the link.
	 */
	async checkPairing(userId: string, serverId: string): Promise<PairingStatusResult> {
		const result = await pendingChallenges.poll<LinkPairingValue>(
			MediaServerLinkService.pairingKey(userId, serverId),
			{ kind: 'link', userId }
		);

		if (result.status === 'pending') return { outcome: 'pending' };
		if (result.status === 'expired') return { outcome: 'no-pairing' };

		if ('conflict' in result.value) {
			return {
				outcome: 'conflict',
				message:
					result.value.conflict === 'server-account-linked-elsewhere'
						? 'This Jellyfin account is already linked to another user.'
						: 'Could not save the link.'
			};
		}
		return { outcome: 'linked', link: result.value.link };
	}

	/** Cancel a pending pairing (user closed the dialog). */
	cancelPairing(userId: string, serverId: string): void {
		pendingChallenges.cancel(MediaServerLinkService.pairingKey(userId, serverId));
	}

	/** List a server's users for the admin-mediated picker. */
	async listServerUsers(serverId: string): Promise<ServerUserOption[] | null> {
		const server = await this.getUserDirectoryServer(serverId);
		if (!server) return null;

		if (server.serverType === 'plex') {
			try {
				return await listPlexServerUsers(server);
			} catch (error) {
				logger.error({ err: error, serverId }, '[MediaServerLink] list Plex users failed');
				return null;
			}
		}

		try {
			const response = await this.jellyfinRequest(server, '/Users');
			if (!response.ok) return null;
			const users = (await response.json()) as Array<{
				Id?: string;
				Name?: string;
				Policy?: { IsAdministrator?: boolean; IsDisabled?: boolean };
			}>;
			return users
				.filter((user) => user.Id && user.Name)
				.map((user) => ({
					id: user.Id!,
					name: user.Name!,
					isAdministrator: Boolean(user.Policy?.IsAdministrator),
					isDisabled: Boolean(user.Policy?.IsDisabled)
				}));
		} catch (error) {
			logger.error({ err: error, serverId }, '[MediaServerLink] list users failed');
			return null;
		}
	}

	/** Admin-mediated link: assign a known server user to a Cinephage account. */
	async adminLink(
		userId: string,
		serverId: string,
		serverUserId: string
	): Promise<AdminLinkResult> {
		const server = await this.getPasswordLinkableServer(serverId);
		if (!server) {
			return { outcome: 'no-server' };
		}

		const users = await this.listServerUsers(serverId);
		const target = users?.find((user) => user.id === serverUserId);
		if (!target) {
			return { outcome: 'unknown-server-user' };
		}

		const inserted = await this.insertLink(userId, serverId, target.id, target.name);
		if ('conflict' in inserted) {
			return {
				outcome: 'conflict',
				message:
					inserted.conflict === 'server-account-linked-elsewhere'
						? 'This Jellyfin account is already linked to another user.'
						: 'Could not save the link.'
			};
		}

		logger.info(
			{ userId, serverId, serverUserId },
			'[MediaServerLink] Linked account via admin assignment'
		);
		return { outcome: 'linked', link: inserted };
	}

	/**
	 * Link a server user the caller has already validated against a fresh
	 * roster fetch. Bulk import uses this so N links cost one /Users call
	 * instead of N; the insert itself still refuses cross-account
	 * duplicates, so a stale validation cannot steal an existing link.
	 */
	async linkValidatedServerUser(
		userId: string,
		serverId: string,
		serverUserId: string,
		serverUsername: string
	): Promise<LinkRecord | { conflict: string }> {
		return this.insertLink(userId, serverId, serverUserId, serverUsername);
	}

	/** Remove a link; scoped to the given Cinephage user. */
	async unlink(userId: string, serverId: string): Promise<boolean> {
		const deleted = await db
			.delete(userMediaServerLinks)
			.where(
				and(eq(userMediaServerLinks.userId, userId), eq(userMediaServerLinks.serverId, serverId))
			)
			.returning({ id: userMediaServerLinks.id });

		if (deleted.length > 0) {
			this.cancelPairing(userId, serverId);
			logger.info({ userId, serverId }, '[MediaServerLink] Unlinked account');
		}
		return deleted.length > 0;
	}

	/**
	 * Fetch a linked account's avatar image from its media server. Returns
	 * the raw body plus content type, or null when the user has no link on
	 * that server or the server has no image for the account.
	 */
	async fetchAvatar(
		userId: string,
		serverId: string
	): Promise<{ body: ArrayBuffer; contentType: string } | null> {
		const links = await this.getLinks(userId);
		const link = links.find((entry) => entry.serverId === serverId);
		if (!link || !PASSWORD_LINKABLE_SERVER_TYPES.has(link.serverType)) {
			return null;
		}

		const server = await this.getPasswordLinkableServer(serverId);
		if (!server) {
			return null;
		}

		try {
			const response = await this.jellyfinRequest(
				server,
				`/Users/${encodeURIComponent(link.serverUserId)}/Images/Primary`
			);
			if (!response.ok) {
				return null;
			}
			return {
				body: await response.arrayBuffer(),
				contentType: response.headers.get('content-type') ?? 'image/png'
			};
		} catch (error) {
			logger.debug({ err: error, serverId }, '[MediaServerLink] Avatar fetch failed');
			return null;
		}
	}
}

export const mediaServerLinkService = new MediaServerLinkService();
