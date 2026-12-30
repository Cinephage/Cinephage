/**
 * SSRF Protection Utilities
 *
 * Provides URL validation and secure fetch functions to prevent
 * Server-Side Request Forgery attacks in proxy endpoints.
 *
 * Two layers of protection:
 *  1. isUrlSafe() - sync, validates the hostname string (fast-path / pre-check)
 *  2. resolveAndValidateUrl() - async, resolves DNS then validates the resolved IP
 *     This prevents DNS rebinding attacks where a hostname resolves to a private IP.
 */

import { promises as dns, type LookupAddress } from 'node:dns';
import { hostname as machineName } from 'node:os';
import { PROXY_FETCH_TIMEOUT_MS } from '#lib/server/streaming/constants.js';

// Allowed URL schemes
export const ALLOWED_SCHEMES = ['http:', 'https:'];

// Maximum redirects to follow
export const MAX_REDIRECTS = 5;

export const BLOCKED_HOSTNAMES = ['localhost', 'localhost.localdomain', '0.0.0.0'];

export interface UrlSafetyResult {
	safe: boolean;
	reason?: string;
}

/**
 * Hosts an operator has declared reachable on purpose, even though they
 * resolve to a private address.
 *
 * The policy below is written for a URL supplied by an anonymous caller (a
 * playlist segment, a redirect, a download link). Some callers instead handle
 * a URL the instance itself authored - a `.strm` file holds the streaming
 * origin we wrote into it - and on a self-hosted deployment that origin is a
 * LAN or Docker-private address. Trust is therefore explicit per call and
 * never global: an empty list keeps the strict public-only rule.
 */
export interface UrlValidationOptions {
	/** Hostnames (or literal IPs) allowed to resolve to a private address. */
	trustedHosts?: readonly string[];
	/**
	 * Allow any RFC1918 address (10/8, 172.16/12, 192.168/16), not just a
	 * specific trusted host. For a feature whose whole point is reaching a
	 * self-hosted LAN service (e.g. a Live TV account opted into local-network
	 * streams), the exact host isn't known in advance the way `trustedHosts`
	 * assumes. Loopback, link-local/cloud-metadata, multicast, CGNAT, and
	 * other reserved ranges stay blocked regardless - see isPrivateLanIpv4().
	 */
	allowPrivateLan?: boolean;
	/**
	 * Set by a caller that fetches the URL through fetchWithTimeout() only. That
	 * checks the addresses again and connects to nothing else, so an answer the
	 * resolver gave a moment ago will do here. Leave it out when something else
	 * connects (a browser, ffprobe): it does a lookup of its own, and the time
	 * between this check and that lookup must stay short.
	 */
	pinnedFetch?: boolean;
}

/** Parse a dotted-quad IPv4 into a 32-bit integer, or null when invalid. */
function ipv4ToInt(ip: string): number | null {
	const parts = ip.split('.');
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const octet = Number(part);
		if (octet > 255) return null;
		value = (value << 8) + octet;
	}
	return value >>> 0;
}

/** CIDR ranges that must never be reachable from a proxied fetch. */
const BLOCKED_IPV4_RANGES: Array<[string, number]> = [
	['0.0.0.0', 8], // "this network"
	['10.0.0.0', 8], // RFC1918
	['100.64.0.0', 10], // CGNAT
	['127.0.0.0', 8], // loopback
	['169.254.0.0', 16], // link-local (cloud metadata)
	['172.16.0.0', 12], // RFC1918
	['192.0.0.0', 24], // IETF protocol assignments
	['192.0.2.0', 24], // TEST-NET-1
	['192.88.99.0', 24], // 6to4 relay anycast
	['192.168.0.0', 16], // RFC1918
	['198.18.0.0', 15], // benchmarking
	['198.51.100.0', 24], // TEST-NET-2
	['203.0.113.0', 24], // TEST-NET-3
	['224.0.0.0', 4], // multicast
	['240.0.0.0', 4] // reserved, includes 255.255.255.255
];

function isBlockedIpv4(ip: string): boolean {
	const value = ipv4ToInt(ip);
	if (value === null) return true; // Unparseable: fail closed.
	for (const [base, bits] of BLOCKED_IPV4_RANGES) {
		const baseValue = ipv4ToInt(base)!;
		const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
		if ((value & mask) === (baseValue & mask)) return true;
	}
	return false;
}

/**
 * Expand an IPv6 address to its eight 16-bit groups.
 * Handles `::` shorthand and a trailing embedded IPv4 (`::ffff:1.2.3.4`).
 */
function expandIpv6(ip: string): number[] | null {
	let address = ip.toLowerCase();

	// Strip a zone id (`%eth0`) if present.
	const zoneIndex = address.indexOf('%');
	if (zoneIndex !== -1) address = address.slice(0, zoneIndex);

	// Convert a trailing dotted IPv4 into two hex groups.
	const embeddedV4 = address.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
	if (embeddedV4) {
		const value = ipv4ToInt(embeddedV4[2]);
		if (value === null) return null;
		address = `${embeddedV4[1]}${((value >>> 16) & 0xffff).toString(16)}:${(value & 0xffff).toString(16)}`;
	}

	const halves = address.split('::');
	if (halves.length > 2) return null;

	const parseGroups = (part: string): number[] | null => {
		if (part === '') return [];
		const groups: number[] = [];
		for (const group of part.split(':')) {
			if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
			groups.push(parseInt(group, 16));
		}
		return groups;
	};

	const head = parseGroups(halves[0]);
	const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
	if (!head || !tail) return null;

	if (halves.length === 1) {
		return head.length === 8 ? head : null;
	}
	const fill = 8 - head.length - tail.length;
	if (fill < 0) return null;
	return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

/**
 * True for IPv6 addresses that are loopback, unspecified, link-local,
 * unique-local, multicast, or encode an IPv4 address that is itself blocked.
 */
function isBlockedIpv6(ip: string): boolean {
	const groups = expandIpv6(ip);
	if (!groups) return true; // Unparseable: fail closed.

	const first = groups[0];
	const allZeroPrefix = groups.slice(0, 5).every((group) => group === 0);

	// :: and ::1
	if (allZeroPrefix && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
		return true;
	}

	const ipv4FromLowGroups = (): string =>
		`${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;

	// IPv4-mapped ::ffff:a.b.c.d - groups 0-4 zero, group 5 is ffff.
	if (allZeroPrefix && groups[5] === 0xffff) {
		return isBlockedIpv4(ipv4FromLowGroups());
	}
	// IPv4-translated ::ffff:0:a.b.c.d - groups 0-3 zero, group 4 ffff,
	// group 5 zero. (RFC 2765 / SIIT.)
	if (groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0) {
		return isBlockedIpv4(ipv4FromLowGroups());
	}
	// Deprecated IPv4-compatible ::a.b.c.d - groups 0-5 zero.
	if (allZeroPrefix && groups[5] === 0) {
		return isBlockedIpv4(ipv4FromLowGroups());
	}

	// fc00::/7 unique local (fc00:: through fdff::).
	if ((first & 0xfe00) === 0xfc00) return true;
	// fe80::/10 link-local (fe80:: through febf::).
	if ((first & 0xffc0) === 0xfe80) return true;
	// fec0::/10 deprecated site-local.
	if ((first & 0xffc0) === 0xfec0) return true;
	// ff00::/8 multicast.
	if ((first & 0xff00) === 0xff00) return true;
	// 64:ff9b::/96 NAT64 and 64:ff9b:1::/48 local-use NAT64.
	if (first === 0x64 && groups[1] === 0xff9b) {
		const ipv4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
		return groups[2] === 0 ? isBlockedIpv4(ipv4) : true;
	}
	// 2002::/16 6to4 embeds an IPv4 address in groups 1-2.
	if (first === 0x2002) {
		const ipv4 = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`;
		if (isBlockedIpv4(ipv4)) return true;
	}
	// 2001::/32 Teredo and 2001:db8::/32 documentation.
	if (first === 0x2001) {
		if (groups[1] === 0x0000) return true;
		if (groups[1] === 0x0db8) return true;
	}
	// 100::/64 discard prefix: 0100:0000:0000:0000::/64.
	if (first === 0x0100 && groups.slice(1, 4).every((group) => group === 0)) return true;

	return false;
}

/**
 * Check if an IP address (v4 or v6) is private, reserved, or otherwise
 * unreachable from the public internet. Unparseable input fails closed, so
 * callers must only pass something they believe to be an address.
 */
export function isPrivateIp(ip: string): boolean {
	const normalized = ip.trim().replace(/^\[|\]$/g, '');

	if (normalized.includes(':')) {
		return isBlockedIpv6(normalized);
	}
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(normalized)) {
		return isBlockedIpv4(normalized);
	}
	// Not an IP literal - treat as blocked so no caller mistakes it for an address.
	return true;
}

/** True when the hostname is an IPv4 or IPv6 literal rather than a DNS name. */
function isIpLiteral(hostname: string): boolean {
	const normalized = hostname.trim().replace(/^\[|\]$/g, '');
	if (normalized.includes(':')) return true;
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(normalized);
}

/**
 * Validates that a URL is safe to proxy (not internal/private network).
 *
 * This is a **synchronous** fast-path that checks the hostname string only.
 * It catches obvious cases (literal IPs, blocked hostnames) but cannot
 * prevent DNS rebinding. For full protection, use resolveAndValidateUrl().
 */
export function isUrlSafe(
	urlString: string,
	trustedHosts: readonly string[] = [],
	allowPrivateLan = false
): UrlSafetyResult {
	try {
		const url = new URL(urlString);

		// Check scheme
		if (!ALLOWED_SCHEMES.includes(url.protocol)) {
			return { safe: false, reason: `Invalid scheme: ${url.protocol}` };
		}

		// url.hostname strips brackets from IPv6 (e.g., "[::1]" → "::1")
		const hostname = normalizeHostname(url.hostname);

		// Check for blocked hostnames
		if (BLOCKED_HOSTNAMES.includes(hostname)) {
			return { safe: false, reason: 'Blocked hostname' };
		}

		// A DNS name is not an IP: only literal addresses are checked here.
		// Hostnames are resolved and checked in resolveAndValidateUrl().
		if (
			isIpLiteral(hostname) &&
			isPrivateIp(hostname) &&
			!isTrustedHost(hostname, trustedHosts) &&
			!(allowPrivateLan && isPrivateLanIpv4(hostname))
		) {
			return { safe: false, reason: 'Private/internal IP address' };
		}

		return { safe: true };
	} catch {
		return { safe: false, reason: 'Invalid URL format' };
	}
}

/**
 * How long an answer of the resolver is used again. A live stream asks for a
 * playlist or a segment every second or two, Node does not cache lookups, and
 * some resolvers refuse every query of a client that asks too often. The time
 * counts from the question, so no answer is used for longer than this after the
 * resolver was asked, however slow it was.
 */
const ANSWER_LIFETIME_MS = 30_000;
const MAX_REMEMBERED_ANSWERS = 256;

/**
 * How long Node waits for a connection to one of several addresses before it
 * gives that one up and goes on to the next. Shorter than a second, and a good
 * address is given up when one packet is lost, as that is only sent again then.
 * Longer, and a live stream falls behind when the first address stays silent, as
 * every playlist and segment waits for it.
 */
const CONNECT_ATTEMPT_TIMEOUT_MS = 1_500;

/**
 * What the resolver said about each hostname, not whether it was allowed: every
 * request judges the addresses under its own policy.
 */
const answers = new Map<string, { addresses: Promise<LookupAddress[]>; expiresAt: number }>();

function lookupAddresses(hostname: string): Promise<LookupAddress[]> {
	return dns.lookup(hostname, { all: true, verbatim: true });
}

/** Like lookupAddresses(), but uses an answer again for a short time. */
function recentAddresses(hostname: string): Promise<LookupAddress[]> {
	const known = answers.get(hostname);
	if (known && performance.now() < known.expiresAt) return known.addresses;

	const answer = {
		addresses: lookupAddresses(hostname),
		expiresAt: performance.now() + ANSWER_LIFETIME_MS
	};
	// Deleted first, so that the map stays in the order of expiry.
	answers.delete(hostname);
	answers.set(hostname, answer);
	if (answers.size > MAX_REMEMBERED_ANSWERS) answers.delete(answers.keys().next().value!);

	const forget = () => {
		if (answers.get(hostname) === answer) answers.delete(hostname);
	};
	answer.addresses.then((addresses) => {
		if (addresses.length === 0) forget();
	}, forget);
	return answer.addresses;
}

/** Test-only: forget what the resolver said. */
export function clearLookupAnswersForTests(): void {
	answers.clear();
}

/**
 * Resolves a URL's hostname via DNS, then validates the resolved IP address.
 *
 * This prevents DNS rebinding attacks where an attacker's hostname resolves
 * to a private IP. The function:
 *  1. Runs the sync isUrlSafe() check first (fast reject of obvious cases)
 *  2. If the hostname is not already a literal IP, resolves it via DNS
 *  3. Validates the resolved IP against private/reserved ranges
 *
 * Use this for all proxy/fetch operations where the URL comes from user input.
 * Callers handling a URL the instance itself authored (a `.strm` target) may
 * pass `trustedHosts` so that exact host may resolve privately; every other
 * caller keeps the strict public-only rule.
 */
export async function resolveAndValidateUrl(
	urlString: string,
	options: UrlValidationOptions = {}
): Promise<UrlSafetyResult> {
	const { safe, reason } = await checkUrl(urlString, options);
	return safe ? { safe } : { safe, reason };
}

/** The check behind resolveAndValidateUrl(), with the addresses it was made on. */
async function checkUrl(
	urlString: string,
	options: UrlValidationOptions
): Promise<UrlSafetyResult & { addresses?: LookupAddress[] }> {
	const trustedHosts = options.trustedHosts ?? [];
	const allowPrivateLan = options.allowPrivateLan ?? false;

	// Step 1: sync pre-check
	const syncResult = isUrlSafe(urlString, trustedHosts, allowPrivateLan);
	if (!syncResult.safe) {
		return syncResult;
	}

	// Step 2: DNS resolution check
	try {
		const url = new URL(urlString);
		const hostname = normalizeHostname(url.hostname);

		// If hostname is already a literal IP, isUrlSafe already validated it
		if (isLiteralIp(hostname)) {
			return { safe: true };
		}

		// Resolve hostname to IPs and reject if any result is private/reserved,
		// unless the caller declared this exact host as trusted (or, with
		// allowPrivateLan, the address is specifically RFC1918).
		const addresses = await (options.pinnedFetch
			? recentAddresses(hostname)
			: lookupAddresses(hostname));
		if (!isTrustedHost(hostname, trustedHosts)) {
			for (const { address } of addresses) {
				if (isPrivateIp(address) && !(allowPrivateLan && isPrivateLanIpv4(address))) {
					return {
						safe: false,
						reason: `Hostname '${hostname}' resolves to private IP: ${address}`
					};
				}
			}
		}

		return { safe: true, addresses };
	} catch (error) {
		// DNS resolution failure - treat as unsafe (fail-closed)
		const message = error instanceof Error ? error.message : String(error);
		return { safe: false, reason: `DNS resolution failed: ${message}` };
	}
}

/**
 * Check if a hostname string is a literal IP address (v4 or v6).
 */
function isLiteralIp(hostname: string): boolean {
	// IPv4: digits and dots only
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
		return true;
	}
	// IPv6: contains colons (URL parser already strips brackets)
	if (hostname.includes(':')) {
		return true;
	}
	return false;
}

function normalizeHostname(hostname: string): string {
	const lowerHostname = hostname.toLowerCase();
	return lowerHostname.startsWith('[') && lowerHostname.endsWith(']')
		? lowerHostname.slice(1, -1)
		: lowerHostname;
}

/**
 * Normalise a trusted-host entry: lowercase, brackets stripped, a single
 * trailing `:port` dropped. `::` survives, so IPv6 literals keep their form.
 */
function normalizeTrustedEntry(entry: string): string {
	const trimmed = entry.trim();
	const withoutPort =
		trimmed.includes(':') && !trimmed.includes('::') ? trimmed.replace(/:\d+$/, '') : trimmed;
	return normalizeHostname(withoutPort);
}

/**
 * True when the hostname appears in a caller-supplied trusted list. Entries
 * may be bare hostnames, `host:port` pairs, or literal addresses. Nothing
 * here widens the policy on its own - an empty list trusts nothing.
 */
function isTrustedHost(hostname: string, trustedHosts: readonly string[]): boolean {
	if (trustedHosts.length === 0) return false;
	const target = normalizeHostname(hostname);
	return trustedHosts.some((entry) => normalizeTrustedEntry(entry) === target);
}

/**
 * Fetch a URL that came from outside the app, with SSRF protection baked in.
 *
 * Every caller of this function is a proxy or media fetch whose URL is
 * attacker-influenced (a `.strm` target, a playlist segment, a provider
 * download link), so validation is not optional. It:
 *  1. runs {@link resolveAndValidateUrl} (scheme, hostname, resolved IP);
 *  2. pins the socket to the exact addresses that passed, closing the
 *     resolve-then-connect rebinding window;
 *  3. aborts on timeout and forwards the caller's signal.
 *
 * Returns the upstream response, or throws `UnsafeUrlError` when the URL is
 * rejected so callers can map it to a 400/502 without inspecting a result.
 */
export class UnsafeUrlError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'UnsafeUrlError';
	}
}

/** True for an RFC1918 IPv4 address (10/8, 172.16/12, 192.168/16) - the only range `allowPrivateLan` ever widens. */
export function isPrivateLanIpv4(address: string): boolean {
	const ip = ipv4ToInt(address);
	// RFC 1918 ranges: 10/8, 172.16/12, and 192.168/16.
	return ip !== null && (ip >>> 24 === 10 || ip >>> 20 === 0xac1 || ip >>> 16 === 0xc0a8);
}

export async function fetchWithTimeout(
	url: string,
	options: RequestInit & {
		trustedPrivateOrigin?: string;
		/** The private addresses `trustedPrivateOrigin` may have: RFC1918 unless told otherwise. */
		isTrustedAddress?: (address: string) => boolean;
		allowPrivateLan?: boolean;
	},
	timeoutMs: number = PROXY_FETCH_TIMEOUT_MS
): Promise<Response> {
	const {
		trustedPrivateOrigin,
		isTrustedAddress = isPrivateLanIpv4,
		allowPrivateLan = false,
		...request
	} = options;
	const target = URL.parse(url);
	if (!target) throw new UnsafeUrlError('Invalid URL format');

	// Trust applies to this exact operator-configured origin, for one request.
	const trustedHost =
		target.origin === trustedPrivateOrigin && !target.username && !target.password
			? target.hostname
			: undefined;
	const validation = await checkUrl(url, {
		trustedHosts: trustedHost ? [trustedHost] : undefined,
		allowPrivateLan,
		pinnedFetch: true
	});
	if (!validation.safe) {
		throw new UnsafeUrlError(validation.reason ?? 'URL rejected by SSRF policy');
	}

	// `timeoutMs` limits the wait for the headers. The caller's signal stays in
	// force until the body has been read: a source can stall in the middle of it.
	const headerTimeout = new AbortController();
	const signal = request.signal
		? AbortSignal.any([request.signal, headerTimeout.signal])
		: headerTimeout.signal;
	const timeoutId = setTimeout(() => headerTimeout.abort(), timeoutMs);

	// Literal IPs have no DNS step to race, so no dispatcher is needed.
	const hostname = normalizeHostname(target.hostname);
	const redirect = trustedHost ? 'manual' : request.redirect;
	const isAllowedAddress = (address: string): boolean =>
		!isPrivateIp(address) ||
		(trustedHost !== undefined && isTrustedAddress(address)) ||
		(allowPrivateLan && isPrivateLanIpv4(address));

	try {
		if (isIpLiteral(hostname)) {
			// Literal IPs have no DNS step to race, so global fetch is fine.
			if (!isAllowedAddress(hostname)) {
				throw new UnsafeUrlError('Private/internal IP address');
			}
			return await fetch(url, { ...request, redirect, signal });
		}

		// Hostname: pin the connection to the addresses that passed.
		// The Agent MUST come from the same undici copy as the fetch that uses
		// it - Node's global fetch is the *bundled* undici, whose Dispatcher
		// interface differs from the npm package's, and mixing them fails at
		// connect time with `invalid onRequestStart method`.
		const { Agent, fetch: undiciFetch } = await import('undici');

		const resolved = validation.addresses ?? [];
		if (resolved.length === 0) {
			throw new UnsafeUrlError(`No address resolved for '${hostname}'`);
		}
		// The connection must not do a lookup of its own: a rebinding hostname can
		// answer with a public address to pass the check and a private one for the
		// connection. It gets the addresses that were checked. A trusted host was
		// not judged by them, so what is off limits even for it is left out here.
		const pinned = resolved.filter(({ address }) => isAllowedAddress(address));
		if (pinned.length === 0) {
			throw new UnsafeUrlError(
				`Hostname '${hostname}' resolved to private IP: ${resolved[0]!.address}`
			);
		}
		const agent = new Agent({
			connect: {
				autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
				// All of them, so that Node can go on to the next one when the first
				// does not answer. It asks for a single one when told not to do that.
				lookup: (_lookupHost, { all }, callback) => {
					if (all) callback(null, pinned);
					else callback(null, pinned[0]!.address, pinned[0]!.family);
				}
			}
		});

		// undici's RequestInit differs from the DOM type (its `body` excludes
		// Blob); the values are compatible at runtime. undici's Response
		// implements the standard Response surface the callers rely on.
		const init = {
			...request,
			redirect,
			signal,
			dispatcher: agent
		} as unknown as Parameters<typeof undiciFetch>[1];
		let response: Response;
		try {
			response = (await undiciFetch(url, init)) as unknown as Response;
		} catch (error) {
			// No response means no body to wait for: release the agent's sockets
			// now instead of leaving them to its idle timers. The host may have
			// moved to another address: ask for it again the next time.
			answers.delete(hostname);
			void agent.destroy().catch(() => {});
			throw error;
		}

		// The agent owns the connection this body streams on. Closing it here -
		// when only the headers have arrived - deadlocks the response: close()
		// waits on the in-flight request, which cannot complete until someone
		// reads the body that the caller has not received yet, so the call only
		// unwinds when the timeout abort fires and kills the body. Defer the
		// close until the caller has consumed (or cancelled) the body.
		const closeAgent = () => {
			void agent.close().catch(() => {});
		};
		if (response.body) {
			// `cancel` is part of the runtime Transformer spec (fired when the
			// consumer cancels the stream, e.g. a player seeking away) but is
			// missing from this project's TS lib types, hence the cast.
			type StreamTransformer = ConstructorParameters<
				typeof TransformStream<Uint8Array, Uint8Array>
			>[0];
			const transformer = {
				flush: () => closeAgent(),
				cancel: () => closeAgent()
			} as unknown as StreamTransformer;
			const tracked = response.body.pipeThrough(new TransformStream(transformer));
			return new Response(tracked, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers
			}) as unknown as Response;
		}
		closeAgent();
		return response;
	} finally {
		clearTimeout(timeoutId);
	}
}

/** This machine by its usual names. */
const LOOPBACK_HOST = /^(localhost|127(\.\d+){3}|\[::1\])$/;

/** Cloud metadata services that sit inside the ranges isLocalNetwork() allows. */
const ALIBABA_METADATA_IPV4 = '100.100.100.200';
const AWS_METADATA_IPV6 = expandIpv6('fd00:ec2::254')!.join();

/** True for an address of a home network or a VPN such as Tailscale: RFC1918, 100.64/10 and fc00::/7. */
function isLocalNetwork(address: string): boolean {
	if (address.includes(':')) {
		const groups = expandIpv6(address);
		if (!groups || groups.join() === AWS_METADATA_IPV6) return false;
		return (groups[0]! & 0xfe00) === 0xfc00;
	}
	const ip = ipv4ToInt(address);
	// 100.64/10, the range of Tailscale and other VPNs.
	const isShared = ip !== null && ip >>> 22 === 0x191;
	return isPrivateLanIpv4(address) || (isShared && address !== ALIBABA_METADATA_IPV4);
}

/** Endings that nobody can register, so only the local network answers for them. */
const LOCAL_SUFFIX = /\.(home|home\.arpa|internal|lan|local|localdomain|localhost)$/;

/**
 * True when a name that resolves to this machine can be believed. Debian lists
 * the names of the machine as 127.0.1.1 in /etc/hosts. The owner of a public
 * domain could point it here as well, to reach another service through it.
 */
function mayNameThisMachine(hostname: string): boolean {
	return (
		!/[.:]/.test(hostname) ||
		LOCAL_SUFFIX.test(hostname) ||
		hostname === machineName().toLowerCase()
	);
}

/**
 * Fetch one address, without following a redirect. fetchWithTimeout() refuses
 * this machine whoever asks, and most private ranges. An indexer that the
 * operator set up there is the one exception, by the address they typed in.
 */
export async function fetchFromConfiguredOrigin(
	url: string,
	options: Omit<RequestInit, 'redirect'> & { trustedPrivateOrigin?: string },
	timeoutMs: number = PROXY_FETCH_TIMEOUT_MS
): Promise<Response> {
	const { trustedPrivateOrigin, ...init } = options;
	const target = URL.parse(url);
	if (target && target.origin === trustedPrivateOrigin && LOOPBACK_HOST.test(target.hostname)) {
		return fetch(url, {
			...init,
			redirect: 'manual',
			signal: init.signal ?? AbortSignal.timeout(timeoutMs)
		});
	}
	const thisMachine = target !== null && mayNameThisMachine(target.hostname);
	return fetchWithTimeout(
		url,
		{
			...options,
			redirect: 'manual',
			isTrustedAddress: (address) =>
				isLocalNetwork(address) ||
				(thisMachine && (address.startsWith('127.') || address === '::1'))
		},
		timeoutMs
	);
}

export interface FollowRedirectsOptions extends Omit<RequestInit, 'redirect' | 'headers' | 'body'> {
	/** The headers for one address: a redirect may lead to a host that must not see them all. */
	headersFor?: (url: string) => Record<string, string>;
	body?: string;
	/** May resolve to the local network, until a redirect leaves it. */
	trustedPrivateOrigin?: string;
}

/**
 * Fetch a third-party link and follow its redirects, with every address
 * validated and pinned. fetchWithTimeout() only checks the URL it is given, so
 * a redirect that fetch follows by itself can lead to the local network.
 */
export async function fetchFollowingRedirects(
	url: string,
	options: FollowRedirectsOptions = {},
	timeoutMs: number = PROXY_FETCH_TIMEOUT_MS
): Promise<{ response: Response; url: string }> {
	const { headersFor, trustedPrivateOrigin, ...init } = options;
	let { method = 'GET', body } = init;
	let currentUrl = url;
	let trustedOrigin = trustedPrivateOrigin;

	for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
		// Once a third party chose the address, it must not lead back inside.
		if (URL.parse(currentUrl)?.origin !== trustedOrigin) trustedOrigin = undefined;

		const headers = { ...headersFor?.(currentUrl) };
		if (body === undefined) {
			for (const name of Object.keys(headers)) {
				if (name.toLowerCase() === 'content-type') delete headers[name];
			}
		}
		const response = await fetchFromConfiguredOrigin(
			currentUrl,
			{ ...init, method, body, headers, trustedPrivateOrigin: trustedOrigin },
			timeoutMs
		);

		const location = response.headers.get('location');
		if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
			return { response, url: currentUrl };
		}

		await response.body?.cancel();
		currentUrl = new URL(location, currentUrl).toString();
		// As fetch does it: only 307 and 308 send the form again.
		if (response.status !== 307 && response.status !== 308 && method !== 'HEAD') {
			method = 'GET';
			body = undefined;
		}
	}

	throw new UnsafeUrlError('Too many redirects');
}
