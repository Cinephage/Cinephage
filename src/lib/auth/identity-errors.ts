/**
 * Canonical sign-in error codes, shared by the server pipeline and the browser.
 *
 * The values are what the Plex endpoints put in `error.code` and what the OIDC
 * callback puts in `?oidc_error=`; the login and profile pages translate them.
 * One vocabulary means a new provider gets the UI wording for free.
 */

export const IDENTITY_ERROR_CODES = {
	unavailable: 'IDENTITY_UNAVAILABLE',
	noAccess: 'IDENTITY_NO_ACCESS',
	notLinked: 'IDENTITY_NOT_LINKED',
	linkRequired: 'IDENTITY_LINK_REQUIRED',
	accountUnavailable: 'IDENTITY_ACCOUNT_UNAVAILABLE',
	ambiguous: 'IDENTITY_AMBIGUOUS',
	banned: 'IDENTITY_BANNED',
	upstream: 'IDENTITY_UPSTREAM_ERROR',
	rateLimited: 'IDENTITY_RATE_LIMITED',
	/** A write would leave an administrator with no way to sign in. */
	lockout: 'IDENTITY_LOCKOUT',
	/** The interactive flow was not completed in time. */
	expired: 'IDENTITY_EXPIRED',
	/** The provider refused the request (policy, consent). */
	denied: 'IDENTITY_DENIED',
	/** The provider is misconfigured or returned an unusable response. */
	provider: 'IDENTITY_PROVIDER_ERROR',
	alreadyLinked: 'IDENTITY_ALREADY_LINKED',
	linkedElsewhere: 'IDENTITY_LINKED_ELSEWHERE',
	lastSignInMethod: 'IDENTITY_LAST_SIGN_IN_METHOD'
} as const;

export type IdentityErrorCode = (typeof IDENTITY_ERROR_CODES)[keyof typeof IDENTITY_ERROR_CODES];
