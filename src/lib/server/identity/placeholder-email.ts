/**
 * The address an account gets when the provider cannot vouch for a real one.
 *
 * Plex sometimes returns no email and OIDC's `email` claim is only trusted when
 * the provider marked it verified, so both fall back to a placeholder derived
 * from the username and the source. Living here rather than in the media-server
 * import service keeps the dependency pointing the right way: providers use
 * identity, identity does not reach into a linking feature for a helper.
 */

const PLACEHOLDER_SUFFIX = '.users.local';

/** True for an address placeholderEmail() could have produced. */
export function isPlaceholderEmail(email: string): boolean {
	return email.trim().toLowerCase().endsWith(PLACEHOLDER_SUFFIX);
}

export function placeholderEmail(username: string, source: string): string {
	const slug =
		source
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'server';
	return `${username.toLowerCase()}@${slug}${PLACEHOLDER_SUFFIX}`;
}
