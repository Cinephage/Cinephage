/**
 * Custom server entry point for production.
 *
 * This wraps the SvelteKit adapter-node server to configure HTTP settings
 * that improve compatibility with reverse proxies like Nginx.
 *
 * Issue: Node.js has a default keepAliveTimeout of 5 seconds, but reverse
 * proxies (Nginx, Traefik, etc.) typically use 60-75 seconds. This mismatch
 * causes 502 Bad Gateway errors when the proxy tries to reuse a connection
 * that Node already closed.
 *
 * Solution: Set keepAliveTimeout higher than the proxy's timeout.
 */

// Load .env into process.env before any application code runs.
// In dev Vite handles this automatically; in production we need it explicitly.
// If no .env file exists (e.g. Docker with env vars passed directly), this is a no-op.
import 'dotenv/config';
import { BlockList, isIPv4, isIPv6 } from 'node:net';

// Raise the default request body limit. adapter-node reads BODY_SIZE_LIMIT when
// its bundle loads, so this must be set BEFORE the dynamic import below (ESM
// static imports are hoisted and would load the bundle too early). Bulk import
// submits one batch of up to 5000 jobs, which can exceed the 512K default.
process.env.BODY_SIZE_LIMIT ??= '10M';

// KeepAlive note: Node's default keepAliveTimeout is 5s, but reverse proxies
// (Nginx, Traefik) typically use 60-75s. The mismatch causes 502 Bad Gateway
// errors on connection reuse; keepAliveTimeout is raised to 65s below.
// adapter-node 6 exports the underlying http.Server directly (kit 2 wrapped
// it in a ServerApp object, hence the removed `.server` indirection here).
// adapter-node 6 does not read the ORIGIN env when it builds a request URL: it takes
// the Host header and assumes https unless PROTOCOL_HEADER names a header it can read.
// A direct plain-HTTP install therefore mints https:// URLs for the stream proxy, .strm
// files and the Live TV playlist, pointing clients at a TLS port that does not exist.
// Expose the protocol the socket actually used. A deployment that sets PROTOCOL_HEADER
// itself keeps its own value and this block stays out of the way.
const SOCKET_PROTOCOL_HEADER = 'x-cinephage-proto';
const deriveProtocolFromSocket = !process.env.PROTOCOL_HEADER;
if (deriveProtocolFromSocket) process.env.PROTOCOL_HEADER = SOCKET_PROTOCOL_HEADER;

const server = (await import('./build/index.js')).server;

// Client IP resolution for rate limiting.
//
// Better Auth (and adapter-node's getClientAddress) read X-Forwarded-For, and
// the header is fully client-controlled. A directly exposed instance would
// therefore let any client rotate its rate-limit bucket by inventing a fresh
// address per login attempt. When the TCP peer is not a trusted proxy, replace
// the header with the socket address: the proxy chain is only preserved for
// peers in TRUSTED_PROXY_ADDRESSES (loopback by default; a standalone proxy
// the variable replaces the default list, which is what a proxy on a public
// address (or a non-private Docker network) needs.
// Loopback only. A directly connected LAN client is NOT a proxy: on a
// self-hosted instance the people signing in often sit on the same RFC1918
// network, and treating every private peer as a proxy let any of them rotate
// X-Forwarded-For to dodge the login limiter and nominate their own origin.
// A reverse proxy on another address must be named in TRUSTED_PROXY_ADDRESSES.
const DEFAULT_TRUSTED_PROXY_RANGES = ['127.0.0.0/8', '::1/128'];

function normalizeSocketAddress(address) {
	if (!address) return null;
	return address.startsWith('::ffff:') ? address.slice(7) : address;
}

const configuredProxyRanges = (process.env.TRUSTED_PROXY_ADDRESSES || '')
	.split(',')
	.map((part) => part.trim())
	.filter(Boolean);
const proxyRanges = configuredProxyRanges.length
	? configuredProxyRanges
	: DEFAULT_TRUSTED_PROXY_RANGES;

const trustedProxies = new BlockList();
for (const entry of proxyRanges) {
	const [rawAddress, rawPrefix] = entry.split('/');
	const address = normalizeSocketAddress(rawAddress);
	if (!address) continue;
	const family = isIPv6(address) ? 'ipv6' : 'ipv4';
	if (family === 'ipv4' && !isIPv4(address)) continue;
	const maxPrefix = family === 'ipv6' ? 128 : 32;
	const prefix = rawPrefix === undefined ? maxPrefix : Number(rawPrefix);
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) continue;
	trustedProxies.addSubnet(address, prefix, family);
}

function isTrustedProxyPeer(address) {
	const ip = normalizeSocketAddress(address);
	if (!ip) return true;
	if (isIPv4(ip)) return trustedProxies.check(ip, 'ipv4');
	if (isIPv6(ip)) return trustedProxies.check(ip, 'ipv6');
	// An unparseable peer (unix socket, unexpected address family) keeps the
	// existing header rather than replacing it with nothing.
	return true;
}

server.prependListener('request', (req) => {
	const socketIp = normalizeSocketAddress(req.socket?.remoteAddress);
	if (!socketIp || isTrustedProxyPeer(socketIp)) return;
	// A direct client is not a proxy: none of these headers may be honoured.
	// X-Forwarded-For becomes the socket address (per-client rate limiting);
	// the host/proto pair is dropped so a direct client cannot nominate its own
	// origin for Better Auth's origin check or fake the TLS scheme.
	req.headers['x-forwarded-for'] = socketIp;
	delete req.headers['x-forwarded-host'];
	delete req.headers['x-forwarded-proto'];
});

if (deriveProtocolFromSocket) {
	// Runs ahead of adapter-node's own request listener, so the header is in place
	// before the adapter resolves the origin. A proxy that states the scheme wins;
	// one that only forwards a host keeps the adapter's previous behaviour.
	server.prependListener('request', (req) => {
		const headers = req.headers;
		if (!headers || headers[SOCKET_PROTOCOL_HEADER]) return;
		const forwarded = (headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
		if (forwarded === 'http' || forwarded === 'https') {
			headers[SOCKET_PROTOCOL_HEADER] = forwarded;
		} else if (!headers['x-forwarded-host'] && !headers['forwarded']) {
			headers[SOCKET_PROTOCOL_HEADER] = req.socket?.encrypted ? 'https' : 'http';
		}
	});
}

// Set keepAliveTimeout to 65 seconds (higher than typical proxy timeouts of 60s)
// This prevents 502 errors from connection reuse issues
server.keepAliveTimeout = 65000;

// headersTimeout must be higher than keepAliveTimeout
// This is how long the server waits for request headers
server.headersTimeout = 66000;

console.log('Server configured with keepAliveTimeout=65s for reverse proxy compatibility');
console.log(`Body size limit: ${process.env.BODY_SIZE_LIMIT}`);
