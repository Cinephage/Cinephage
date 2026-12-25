function extractIp(hostname: string): string | null {
	const host = hostname.split(':')[0];
	return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ? host : null;
}

function isLocalIp(ip: string): boolean {
	if (ip.startsWith('::ffff:')) ip = ip.slice(7);

	if (ip.includes('.')) {
		const p = ip.split('.').map(Number);
		if (p.length === 4 && p.every((n) => !isNaN(n) && n >= 0 && n <= 255)) {
			if (p[0] === 10) return true;
			if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
			if (p[0] === 192 && p[1] === 168) return true;
			if (p[0] === 127) return true;
			if (p[0] === 169 && p[1] === 254) return true;
		}
	}

	if (ip.includes(':')) {
		if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;
		if (/^fc[0-9a-f]/i.test(ip)) return true;
		if (/^fe80:/i.test(ip)) return true;
	}

	return false;
}

/** Returns true for RFC1918 private ranges, loopback, and link-local origins */
export function isLocalNetworkOrigin(origin: string): boolean {
	try {
		const { hostname } = new URL(origin);
		if (['localhost', '0.0.0.0'].includes(hostname)) return true;
		const ip = extractIp(hostname);
		return ip !== null && isLocalIp(ip);
	} catch {
		return false;
	}
}

/**
 * Normalise a value to its URL origin (scheme + host + port).
 * Returns null for malformed input.
 */
export function toOrigin(value: string): string | null {
	try {
		return new URL(value).origin;
	} catch {
		return null;
	}
}

/**
 * Build the set of explicitly configured trusted origins from env vars.
 * Reads BETTER_AUTH_TRUSTED_ORIGINS, BETTER_AUTH_URL, and ORIGIN.
 */
export function getConfiguredTrustedOrigins(): Set<string> {
	const trusted = new Set<string>();

	const add = (v: string) => {
		const o = toOrigin(v.trim());
		if (o) trusted.add(o);
	};

	if (process.env.BETTER_AUTH_TRUSTED_ORIGINS) {
		for (const o of process.env.BETTER_AUTH_TRUSTED_ORIGINS.split(',')) add(o);
	}
	if (process.env.BETTER_AUTH_URL) add(process.env.BETTER_AUTH_URL);
	if (process.env.ORIGIN) add(process.env.ORIGIN);

	return trusted;
}

/**
 * True if the origin is one the operator explicitly configured (env).
 *
 * Exact match only, deliberately. Trusting every RFC1918/loopback origin let
 * any page served on the local network pass the CSRF guard and Better Auth's
 * origin check - including a sibling service on another port of this same
 * host, whose cookies the browser still sends because SameSite ignores the
 * port. A LAN user's own browser is unaffected: a same-origin request never
 * reaches this check (hooks compares it with the request origin first).
 */
export function isTrustedOrigin(origin: string): boolean {
	return getConfiguredTrustedOrigins().has(origin);
}

/**
 * True for a request origin this instance authored: the operator's configured
 * origins plus any private/loopback address. This answers "may I trust the
 * forwarded host/proto headers on this request?" for URL minting, which is a
 * different question from "may this cross-site origin send credentials?".
 */
export function isTrustedRequestOrigin(origin: string): boolean {
	return isLocalNetworkOrigin(origin) || isTrustedOrigin(origin);
}
