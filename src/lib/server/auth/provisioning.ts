/**
 * Trusted account provisioning marker.
 *
 * Public self-registration is closed: the user.create.before hook refuses
 * any account creation that isn't backed by an admin session. The sanctioned
 * exceptions are the external sign-ins the admin opted in to:
 *   - 'plex': "create accounts for new Plex users" is on, and the caller has
 *     just proven, via plex.tv, access to the admin's own Plex server.
 *   - 'oidc': "create accounts for new users" is on for single sign-on, and
 *     the caller has just presented a validated ID token from the admin's
 *     configured provider, in a group the admin mapped to a role.
 *   - 'jellyfin': the caller proved a media-server account through Quick
 *     Connect, and the provider allows new users.
 *   - 'emby': the caller proved an Emby account by password (Emby has no
 *     Quick Connect), and the provider allows new users.
 * Those code paths run their creation inside runTrustedProvisioning so the
 * hook can tell them apart from a raw sign-up request. The marker lives in AsyncLocalStorage, never in
 * request input, so no client can set it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export type ProvisioningSource = 'plex' | 'oidc' | 'jellyfin' | 'emby';

const storage = new AsyncLocalStorage<{ source: ProvisioningSource }>();

export function runTrustedProvisioning<T>(
	source: ProvisioningSource,
	fn: () => Promise<T>
): Promise<T> {
	return storage.run({ source }, fn);
}

export function getTrustedProvisioningSource(): ProvisioningSource | null {
	return storage.getStore()?.source ?? null;
}
