/**
 * The identity module: one place that answers "who is this, and may they sign
 * in" for every provider. Providers keep their own transport (Plex PIN, OIDC
 * redirect, Jellyfin Quick Connect) and hand this module an IdentityProfile.
 */

export {
	IDENTITY_ERROR_CODES,
	type IdentityErrorCode,
	type IdentityProfile,
	type IdentityResolution,
	type IdentityRole,
	type ServerAccess
} from './types.js';
export {
	resolveIdentity,
	findUserIdByIdentity,
	findIdentityForUser,
	type IdentityResolutionInput
} from './resolve.js';
export {
	createProvisionedUser,
	linkIdentity,
	unlinkIdentity,
	listIdentityProvidersForUser,
	issueSession,
	type IdentityAuthContext
} from './provision.js';
export {
	pendingChallenges,
	PendingCapacityError,
	type PendingOwner,
	type PendingPoll
} from './pending.js';
export {
	wouldLockOut,
	signInMethodsByAccount,
	splitRisks,
	adminHasBreakGlass,
	LockoutError,
	type LockoutChange,
	type LockoutRisk,
	type SignInMethod
} from './guards.js';
export { getSignInPolicy, type SignInPolicy, type SignInProviderPolicy } from './policy.js';
