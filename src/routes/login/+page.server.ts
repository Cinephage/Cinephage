import { resolveAppVersion } from '#lib/server/version.js';
import { isSetupComplete } from '#lib/server/auth/setup.js';
import { mediaServerLinkService } from '#lib/server/mediaServerLink/MediaServerLinkService.js';
import { getOidcLoginOptions } from '#lib/server/auth/oidc-config.js';
import { getSignInPolicy } from '#lib/server/identity/policy.js';
import { isPasswordResetAvailable } from '#lib/server/auth/password-reset.js';

export async function load({ url }) {
	let plexSignIn = false;
	let jellyfinSignIn = false;
  let embySignIn = false;
	let passwordResetAvailable = false;
	let oidc: Awaited<ReturnType<typeof getOidcLoginOptions>> = null;
	try {
		if (await isSetupComplete()) {
			const [hasPlex, oidcOptions, policy, resetAvailable] = await Promise.all([
				mediaServerLinkService.hasPlexSignInServer(),
				getOidcLoginOptions(),
				getSignInPolicy(),
				isPasswordResetAvailable()
			]);
			plexSignIn = hasPlex;
			passwordResetAvailable = resetAvailable;
			oidc = oidcOptions;
			jellyfinSignIn = policy.providers.some(
				(provider) => provider.id === 'jellyfin' && provider.available
			);
			embySignIn = policy.providers.some(
				(provider) => provider.id === 'emby' && provider.available
			);
		}
	} catch {
		// Login must render even if this lookup fails; just hide the buttons.
	}

	// `?local=1` is the break-glass: it always shows the password form.
	const showPasswordForm = !oidc?.hidePasswordForm || url.searchParams.get('local') === '1';

	return {
		version: resolveAppVersion(),
		plexSignIn,
		jellyfinSignIn,
		embySignIn,
		oidc: oidc ? { buttonLabel: oidc.buttonLabel } : null,
		oidcError: url.searchParams.get('oidc_error'),
		showPasswordForm,
		passwordResetAvailable,
		passwordWasReset: url.searchParams.get('reset') === '1'
	};
}
