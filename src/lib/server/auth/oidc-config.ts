/**
 * OpenID Connect sign-in configuration.
 *
 * Stored as one JSON row in the settings table (key `oidc_sign_in`) and
 * edited in Settings -> Users. The client secret is encrypted at rest with
 * the same credential envelope as every other stored secret.
 *
 * The connection fields can also come from the environment, which wins over
 * the stored value and shows as locked in the UI:
 *   OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_BUTTON_LABEL
 * Sign-in policy (new users, role mapping, sync) is always edited in the UI.
 */

import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { decryptCredential, encryptCredential } from '#lib/server/crypto/credentialsCrypto.js';
import { getOidcRedirectUri } from './oidc-client.js';
import { adminHasBreakGlass, splitRisks, wouldLockOut } from '#lib/server/identity/guards.js';

const SETTINGS_KEY = 'oidc_sign_in';
const SECRET_PURPOSE = 'oidc-client-secret';
const SECRET_RECORD_ID = SETTINGS_KEY;

export const OIDC_DEFAULT_BUTTON_LABEL = 'Single sign-on';
export const OIDC_DEFAULT_GROUPS_CLAIM = 'groups';

export const oidcRoleMappingSchema = z.object({
	group: z.string().trim().min(1).max(256),
	role: z.enum(['admin', 'user'])
});
export type OidcRoleMapping = z.infer<typeof oidcRoleMappingSchema>;

/** The editable policy, shared by the settings API and storage. */
export const oidcPolicySchema = z.object({
	enabled: z.boolean(),
	/** Create a Cinephage account for a provider user with none. */
	newUserSignIn: z.boolean(),
	/**
	 * Sign an unknown `sub` in as the existing account with the same email,
	 * when the provider marks that email verified. Off by default: it trusts
	 * the provider's addresses with every local account, admins included.
	 */
	linkByVerifiedEmail: z.boolean().default(false),
	/** Claim holding the user's groups (Authentik: `groups`, Keycloak/Zitadel often `roles`). */
	groupsClaim: z.string().trim().min(1).max(128),
	/**
	 * Group -> role rows. A member of any `admin` group is an admin. When at
	 * least one `user` row exists, a member of no listed group is refused;
	 * with no `user` rows, everyone the provider signs in is allowed.
	 */
	roleMappings: z.array(oidcRoleMappingSchema).max(100),
	/** Re-apply the mapped role at every sign-in (off: only at creation). */
	syncRole: z.boolean(),
	/** Show only the SSO button on /login (`/login?local=1` still shows the form). */
	hidePasswordForm: z.boolean()
});
export type OidcPolicy = z.infer<typeof oidcPolicySchema>;

const storedSchema = oidcPolicySchema.extend({
	issuerUrl: z.string().default(''),
	clientId: z.string().default(''),
	clientSecret: z.string().nullable().default(null),
	buttonLabel: z.string().default('')
});
type StoredConfig = z.infer<typeof storedSchema>;

export const OIDC_ENV_FIELDS = {
	issuerUrl: 'OIDC_ISSUER_URL',
	clientId: 'OIDC_CLIENT_ID',
	clientSecret: 'OIDC_CLIENT_SECRET',
	buttonLabel: 'OIDC_BUTTON_LABEL'
} as const;
/**
 * The settings form's update body: `linkByVerifiedEmail` is optional so a
 * PUT that omits it keeps the stored value. The `oidcPolicySchema`
 * default stays for reading rows saved before the field existed.
 */
export const oidcPolicyUpdateSchema = oidcPolicySchema.extend({
	linkByVerifiedEmail: z.boolean().optional()
});

export type OidcEnvField = keyof typeof OIDC_ENV_FIELDS;

const DEFAULT_STORED: StoredConfig = {
	enabled: false,
	newUserSignIn: false,
	linkByVerifiedEmail: false,
	groupsClaim: OIDC_DEFAULT_GROUPS_CLAIM,
	roleMappings: [],
	syncRole: true,
	hidePasswordForm: false,
	issuerUrl: '',
	clientId: '',
	clientSecret: null,
	buttonLabel: ''
};

/** Effective configuration, env overrides applied and the secret decrypted. */
export interface OidcConfig extends OidcPolicy {
	issuerUrl: string;
	clientId: string;
	clientSecret: string | null;
	buttonLabel: string;
	/** Fields whose value comes from the environment. */
	envLocked: OidcEnvField[];
}

function envValue(field: OidcEnvField): string | undefined {
	const value = process.env[OIDC_ENV_FIELDS[field]]?.trim();
	return value ? value : undefined;
}

async function readStored(): Promise<StoredConfig> {
	const row = await db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, SETTINGS_KEY))
		.get();
	if (!row?.value) return { ...DEFAULT_STORED };
	try {
		const parsed = storedSchema.safeParse(JSON.parse(row.value));
		return parsed.success ? parsed.data : { ...DEFAULT_STORED };
	} catch {
		return { ...DEFAULT_STORED };
	}
}

async function writeStored(config: StoredConfig): Promise<void> {
	const value = JSON.stringify(config);
	await db
		.insert(settings)
		.values({ key: SETTINGS_KEY, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } });
}

/** Everything but the decrypted secret: enough for the login page and settings UI. */
export type OidcPublicConfig = Omit<OidcConfig, 'clientSecret'> & { hasClientSecret: boolean };

function resolvePublic(stored: StoredConfig): OidcPublicConfig {
	const envLocked = (Object.keys(OIDC_ENV_FIELDS) as OidcEnvField[]).filter(
		(field) => envValue(field) !== undefined
	);
	return {
		enabled: stored.enabled,
		newUserSignIn: stored.newUserSignIn,
		linkByVerifiedEmail: stored.linkByVerifiedEmail,
		groupsClaim: stored.groupsClaim,
		roleMappings: stored.roleMappings,
		syncRole: stored.syncRole,
		hidePasswordForm: stored.hidePasswordForm,
		issuerUrl: envValue('issuerUrl') ?? stored.issuerUrl,
		clientId: envValue('clientId') ?? stored.clientId,
		buttonLabel: envValue('buttonLabel') ?? (stored.buttonLabel || OIDC_DEFAULT_BUTTON_LABEL),
		hasClientSecret: envValue('clientSecret') !== undefined || stored.clientSecret !== null,
		envLocked
	};
}

/** The configuration without decrypting the client secret. */
export async function getOidcPublicConfig(): Promise<OidcPublicConfig> {
	return resolvePublic(await readStored());
}

/** Effective configuration with the client secret decrypted, for a sign-in. */
export async function getOidcConfig(): Promise<OidcConfig> {
	const stored = await readStored();
	const { hasClientSecret: _hasSecret, ...rest } = resolvePublic(stored);
	const envSecret = envValue('clientSecret');
	const clientSecret =
		envSecret ??
		(stored.clientSecret
			? decryptCredential(SECRET_PURPOSE, SECRET_RECORD_ID, stored.clientSecret, 'oidc')
			: null);
	return { ...rest, clientSecret };
}

/** Enabled and complete enough to start a sign-in. */
export function isOidcUsable(
	config: Pick<OidcConfig, 'enabled' | 'issuerUrl' | 'clientId'>
): boolean {
	return config.enabled && config.issuerUrl !== '' && config.clientId !== '';
}

export interface OidcConfigUpdate extends Omit<OidcPolicy, 'linkByVerifiedEmail'> {
	/** undefined keeps the stored value. */
	linkByVerifiedEmail?: boolean;
	issuerUrl?: string;
	clientId?: string;
	/** undefined keeps the stored secret, '' clears it. */
	clientSecret?: string;
	buttonLabel?: string;
}

/**
 * Why a save was refused. The settings route turns these into 400 / 409 so the
 * form can say what to fix instead of a generic "couldn't save".
 */
export type OidcSettingsErrorCode = 'incomplete' | 'no-admin-password' | 'lockout';

export class OidcSettingsError extends Error {
	constructor(readonly code: OidcSettingsErrorCode) {
		super(code);
		this.name = 'OidcSettingsError';
	}
}

/** Save the editable fields. Connection fields set by env are left untouched. */
export async function saveOidcConfig(update: OidcConfigUpdate): Promise<{ strandedUsers: number }> {
	const stored = await readStored();
	const next: StoredConfig = {
		...stored,
		enabled: update.enabled,
		newUserSignIn: update.newUserSignIn,
		linkByVerifiedEmail: update.linkByVerifiedEmail ?? stored.linkByVerifiedEmail,
		groupsClaim: update.groupsClaim,
		roleMappings: update.roleMappings,
		syncRole: update.syncRole,
		hidePasswordForm: update.hidePasswordForm
	};
	if (update.issuerUrl !== undefined) next.issuerUrl = update.issuerUrl.trim();
	if (update.clientId !== undefined) next.clientId = update.clientId.trim();
	if (update.buttonLabel !== undefined) next.buttonLabel = update.buttonLabel.trim();
	if (update.clientSecret !== undefined) {
		next.clientSecret =
			update.clientSecret === ''
				? null
				: encryptCredential(SECRET_PURPOSE, SECRET_RECORD_ID, update.clientSecret);
	}

	// An enabled sign-in that cannot start reads as "the button is missing" on
	// the login page, so refuse it here rather than store a dead switch. The
	// issuer and client id may come from the environment instead.
	const issuer = envValue('issuerUrl') ?? next.issuerUrl;
	const clientId = envValue('clientId') ?? next.clientId;
	if (next.enabled && (issuer === '' || clientId === '')) {
		throw new OidcSettingsError('incomplete');
	}

	// Hiding the password form is the one switch that can remove the last way
	// in: an account with no credential row cannot use the break-glass form at
	// /login?local=1, so an outage at the provider would lock everyone out.
	if (next.hidePasswordForm && !(await adminHasBreakGlass())) {
		throw new OidcSettingsError('no-admin-password');
	}

	// Switching SSO off is the same class of change as hiding the form, and it
	// used to be unguarded: an SSO-only admin has no credential row, so losing
	// the provider means losing the instance. Refuse when an admin would be
	// stranded; report stranded non-admins so the caller can warn.
	let strandedUsers = 0;
	if (stored.enabled && !next.enabled) {
		const risks = await wouldLockOut({ kind: 'disable-provider', provider: 'oidc' });
		const split = splitRisks(risks);
		if (split.admins.length > 0) throw new OidcSettingsError('lockout');
		strandedUsers = split.users.length;
	}

	await writeStored(next);
	return { strandedUsers };
}

/** What the admin settings UI sees: no secret, just whether one is set. */
export async function getOidcSettingsView() {
	return { settings: await getOidcPublicConfig(), callbackUrl: getOidcRedirectUri() };
}

/** What the login page needs, or null when the button should not show. */
export async function getOidcLoginOptions(): Promise<{
	buttonLabel: string;
	hidePasswordForm: boolean;
} | null> {
	const config = await getOidcPublicConfig();
	if (!isOidcUsable(config)) return null;
	return { buttonLabel: config.buttonLabel, hidePasswordForm: config.hidePasswordForm };
}
