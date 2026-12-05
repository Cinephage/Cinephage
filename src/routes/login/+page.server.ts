import { resolveAppVersion } from '#lib/server/version.js';
import { isSetupComplete } from '#lib/server/auth/setup.js';
import { mediaServerLinkService } from '#lib/server/mediaServerLink/MediaServerLinkService.js';
import { getOidcLoginOptions } from '#lib/server/auth/oidc-config.js';

export async function load({ url }) {
	let plexSignIn = false;
	let oidc: Awaited<ReturnType<typeof getOidcLoginOptions>> = null;
	try {
		if (await isSetupComplete()) {
			[plexSignIn, oidc] = await Promise.all([
				mediaServerLinkService.hasPlexSignInServer(),
				getOidcLoginOptions()
			]);
		}
	} catch {
		// Login must render even if this lookup fails; just hide the buttons.
	}

	// `?local=1` is the break-glass: it always shows the password form.
	const showPasswordForm = !oidc?.hidePasswordForm || url.searchParams.get('local') === '1';

	return {
		version: resolveAppVersion(),
		plexSignIn,
		oidc: oidc ? { buttonLabel: oidc.buttonLabel } : null,
		oidcError: url.searchParams.get('oidc_error'),
		showPasswordForm
	};
}
