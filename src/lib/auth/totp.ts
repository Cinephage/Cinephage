import { encode } from 'uqr';

/**
 * What an authenticator app needs. better-auth names the entry after the email
 * address, which nobody signs in with here: the username takes its place.
 */
export function describeTotp(totpUri: string, username: string): { uri: string; key: string } {
	const uri = totpUri.replace(
		/^(otpauth:\/\/totp\/[^:?]*:)[^?]*/,
		(_, issuer: string) => issuer + encodeURIComponent(username)
	);
	const key = new URLSearchParams(uri.split('?')[1]).get('secret') ?? '';
	return { uri, key: key.replace(/(.{4})(?=.)/g, '$1 ') };
}

/** A QR code as one SVG path, a unit per module, with the margin scanners need. */
export function qrPath(text: string): { size: number; path: string } {
	const { data, size } = encode(text, { ecc: 'M', border: 2 });
	const path = data
		.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
		.join('');
	return { size, path };
}
