/**
 * One read view of "which sign-in methods exist right now".
 *
 * The policy behind these switches still lives where it always did (the OIDC
 * settings row, the per-server plex_sign_in column, the Plex new-user setting),
 * and each of those remains the owner of its own fields. What was missing is a
 * single answer to the question every surface asks - the login page, the
 * profile page, the lockout guard - so they stop assembling it themselves from
 * three services and drifting apart.
 */

import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/MediaBrowserManager.js';
import { getSystemSettingsService } from '#lib/server/settings/SystemSettingsService.js';
import { getOidcPublicConfig, isOidcUsable } from '#lib/server/auth/oidc-config.js';

export interface SignInProviderPolicy {
	id: 'plex' | 'oidc' | 'jellyfin' | 'emby';
	label: string;
	/** The provider can be offered on /login at all. */
	available: boolean;
	/** An unknown provider identity may create a local account. */
	allowNewUsers: boolean;
}

export interface SignInPolicy {
	local: { enabled: boolean };
	hidePasswordForm: boolean;
	providers: SignInProviderPolicy[];
}

export async function getSignInPolicy(): Promise<SignInPolicy> {
	const [servers, oidc, plexNewUsers] = await Promise.all([
		getMediaBrowserManager().getServers(),
		getOidcPublicConfig().catch(() => null),
		getSystemSettingsService()
			.getPlexNewUserSignIn()
			.catch(() => false)
	]);

	const plexServers = servers.filter((server) => server.enabled && server.serverType === 'plex');
	const jellyfinSignInServers = servers.filter(
		(server) => server.enabled && server.serverType === 'jellyfin' && server.jellyfinSignIn
	);
	const embySignInServers = servers.filter(
		(server) => server.enabled && server.serverType === 'emby' && server.embySignIn
	);

	const providers: SignInProviderPolicy[] = [];

	if (plexServers.some((server) => server.plexSignIn)) {
		providers.push({
			id: 'plex',
			label: 'Plex',
			available: true,
			allowNewUsers: plexNewUsers
		});
	}
	if (oidc && isOidcUsable(oidc)) {
		providers.push({
			id: 'oidc',
			label: oidc.buttonLabel || 'Single sign-on',
			available: true,
			allowNewUsers: oidc.newUserSignIn
		});
	}
	// Availability is "sign-in opted in on at least one server"; whether Quick
	// Connect itself is switched on there is only known by asking it, which
	// the begin endpoint does. Checking here would put a network call on the
	// login page.
	if (jellyfinSignInServers.length > 0) {
		providers.push({
			id: 'jellyfin',
			label: 'Jellyfin',
			available: true,
			allowNewUsers: false
		});
	}
	// Emby has no Quick Connect, so sign-in is a password form instead.
	if (embySignInServers.length > 0) {
		providers.push({
			id: 'emby',
			label: 'Emby',
			available: true,
			allowNewUsers: false
		});
	}

	return {
		local: { enabled: true },
		hidePasswordForm: oidc?.hidePasswordForm === true && oidc.enabled,
		providers
	};
}
