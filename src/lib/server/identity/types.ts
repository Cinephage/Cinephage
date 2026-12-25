/**
 * Shared vocabulary for every sign-in provider.
 *
 * The provider layer used to have one outcome set per provider (Plex errors as
 * JSON codes, OIDC errors as redirect codes) and one decision function each.
 * Everything that answers "who is this, and may they sign in" now speaks this
 * file: providers produce an IdentityProfile, resolve.ts turns it into an
 * IdentityResolution, and the routes/UI translate IdentityErrorCode.
 */

export type IdentityRole = 'admin' | 'user';

// The codes live in a client-safe module so the login page and the server
// pipeline cannot drift apart; re-exported here for server callers.
export { IDENTITY_ERROR_CODES, type IdentityErrorCode } from '#lib/auth/identity-errors.js';

/** A media-server account the provider proved the caller owns. */
export interface ServerAccess {
	serverId: string;
	serverUserId: string;
	serverUsername: string;
}

/**
 * What a provider hands the pipeline once the caller has proved the identity.
 * `subject` is the provider's immutable id for the person - never an email or
 * a display name.
 */
export interface IdentityProfile {
	providerId: string;
	subject: string;
	username: string;
	email: string;
	role?: IdentityRole;
	avatarUrl?: string | null;
	/** Present when the provider can also attribute a media-server account. */
	serverAccess?: ServerAccess[];
}

export type IdentityResolution =
	| { outcome: 'matched'; userId: string }
	| { outcome: 'provision'; username: string; email: string; role: IdentityRole }
	| { outcome: 'link-required'; username: string }
	| { outcome: 'not-linked' }
	| {
			outcome: 'account-unavailable';
			reason: 'invalid-username' | 'username-taken' | 'email-taken';
	  };
