/**
 * Plex sign-in decision.
 *
 * Given the plex.tv account behind a freshly approved PIN, decide which local
 * account (if any) it signs in as. Access is re-read from plex.tv on every
 * sign-in, so a revoked share stops working immediately.
 *
 * The account-resolution rules themselves (sub-only matching, username/email
 * uniqueness, the new-user gate) live in identity/resolve.ts - this file only
 * supplies what is Plex-specific: the server-access check and the fact that a
 * name clash is a refusal rather than an offer to link, because a Plex user
 * cannot prove ownership of an existing local account.
 */

import { getSystemSettingsService } from '#lib/server/settings/SystemSettingsService.js';
import { resolveIdentity } from '#lib/server/identity/resolve.js';
import { placeholderEmail } from '#lib/server/identity/placeholder-email.js';
import {
	mediaServerLinkService,
	type PlexServerAccess
} from '#lib/server/mediaServerLink/MediaServerLinkService.js';
import type { PlexAccount } from '#lib/server/identity/providers/plexTv.js';

export type PlexSignInDecision =
	| { outcome: 'existing'; userId: string }
	| {
			outcome: 'provision';
			username: string;
			email: string;
			servers: PlexServerAccess[];
	  }
	/** No configured Plex server is shared with this account. */
	| { outcome: 'no-access' }
	/** Has access, but no linked account and new-user sign-in is off. */
	| { outcome: 'not-linked' }
	/** Would provision, but the Plex name or email can't become an account. */
	| { outcome: 'account-unavailable' }
	/** Linked to different local accounts on different servers. */
	| { outcome: 'ambiguous' }
	| { outcome: 'server-error' };

export async function resolvePlexSignIn(account: PlexAccount): Promise<PlexSignInDecision> {
	const access = await mediaServerLinkService.findPlexAccess(account.id);
	if (access.outcome !== 'ok') return { outcome: 'server-error' };
	if (access.servers.length === 0) return { outcome: 'no-access' };

	const linkedUserIds = await mediaServerLinkService.findUsersLinkedToServerAccount(
		access.servers.map((server) => server.serverId),
		account.id
	);
	if (linkedUserIds.length === 1) {
		return { outcome: 'existing', userId: linkedUserIds[0]! };
	}
	if (linkedUserIds.length > 1) {
		return { outcome: 'ambiguous' };
	}

	// The roster name is the Plex username (or a managed user's title).
	const username = access.servers[0]!.serverUsername;
	const email = account.email ?? placeholderEmail(username, access.servers[0]!.serverName);
	const allowNewUsers = await getSystemSettingsService().getPlexNewUserSignIn();

	const resolution = await resolveIdentity({
		providerId: 'plex',
		subject: account.id,
		username,
		email,
		allowNewUsers,
		onUsernameTaken: 'account-unavailable'
	});

	switch (resolution.outcome) {
		case 'matched':
			return { outcome: 'existing', userId: resolution.userId };
		case 'provision':
			return {
				outcome: 'provision',
				username: resolution.username,
				email: resolution.email,
				servers: access.servers
			};
		case 'not-linked':
			return { outcome: 'not-linked' };
		case 'link-required':
			// Plex never offers a link: the caller cannot prove the local account.
			return { outcome: 'account-unavailable' };
		case 'account-unavailable':
			return { outcome: 'account-unavailable' };
	}
}
