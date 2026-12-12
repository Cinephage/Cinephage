/**
 * Jellyfin as an identity provider: Quick Connect over a configured server.
 *
 * Quick Connect is a device-code flow: this app asks the server for a short
 * code, the user approves it in Jellyfin's own UI, and the server then answers
 * with that user's identity. The access token the exchange returns is read for
 * the identity and discarded - same rule as Plex, no media-server credentials
 * are ever stored.
 *
 * This file owns the HTTP details so both consumers (sign-in and the profile's
 * account link) talk to one implementation.
 */

import { MediaBrowserClient } from '#lib/server/notifications/mediabrowser/MediaBrowserClient.js';
import type { MediaBrowserServerRecord } from '#lib/server/db/schema.js';

const REQUEST_TIMEOUT_MS = 10_000;
/** Jellyfin expires a Quick Connect request after ~10 minutes. */
export const QUICK_CONNECT_TTL_MS = 10 * 60 * 1000;

/** Device identity for identity operations, distinct from the notifier's. */
const IDENTITY_DEVICE = 'cinephage-identity';

export interface JellyfinIdentity {
	serverId: string;
	serverUserId: string;
	username: string;
}

export class JellyfinUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'JellyfinUnavailableError';
	}
}

/** `providerId` is 'jellyfin'; the subject is per server, so compose it. */
export function jellyfinSubject(serverId: string, serverUserId: string): string {
	return `${serverId}:${serverUserId}`;
}

/**
 * `providerId` is 'emby'; Emby has no Quick Connect, but shares Jellyfin's
 * /Users/AuthenticateByName shape, so emby-plugin.ts authenticates through
 * authenticateJellyfinUser() below and only needs its own subject composer.
 */
export function embySubject(serverId: string, serverUserId: string): string {
	return `${serverId}:${serverUserId}`;
}

function authHeaders(server: MediaBrowserServerRecord): Record<string, string> {
	const headers = MediaBrowserClient.authHeadersFor(server.serverType, server.apiKey);
	if (typeof headers.Authorization === 'string') {
		headers.Authorization = headers.Authorization.replace(
			'DeviceId="cinephage-server"',
			`DeviceId="${IDENTITY_DEVICE}"`
		);
	}
	return headers;
}

export async function jellyfinRequest(
	server: MediaBrowserServerRecord,
	path: string,
	init: RequestInit = {}
): Promise<Response> {
	return fetch(`${server.host.replace(/\/+$/, '')}${path}`, {
		...init,
		headers: {
			Accept: 'application/json',
			'Content-Type': 'application/json',
			...authHeaders(server),
			...init.headers
		},
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
}

export async function isQuickConnectEnabled(server: MediaBrowserServerRecord): Promise<boolean> {
	try {
		const response = await jellyfinRequest(server, '/QuickConnect/Enabled');
		if (!response.ok) return false;
		return (await response.json()) === true;
	} catch {
		return false;
	}
}

/** Start a Quick Connect request. The secret never leaves this process. */
export async function startQuickConnect(
	server: MediaBrowserServerRecord
): Promise<{ code: string; secret: string }> {
	const response = await jellyfinRequest(server, '/QuickConnect/Initiate', { method: 'POST' });
	if (!response.ok) {
		throw new JellyfinUnavailableError(`QuickConnect initiate failed with ${response.status}`);
	}
	const body = (await response.json()) as { Secret?: string; Code?: string };
	if (!body.Secret || !body.Code) {
		throw new JellyfinUnavailableError('Malformed QuickConnect response');
	}
	return { code: body.Code, secret: body.Secret };
}

/**
 * Poll one Quick Connect request. 'expired' means the server no longer knows
 * the secret; 'ready' carries the identity and consumes the request.
 */
export async function pollQuickConnect(
	server: MediaBrowserServerRecord,
	secret: string
): Promise<
	{ status: 'pending' } | { status: 'expired' } | { status: 'ready'; value: JellyfinIdentity }
> {
	const statusResponse = await jellyfinRequest(
		server,
		`/QuickConnect/Connect?secret=${encodeURIComponent(secret)}`
	);
	if (statusResponse.status === 404) return { status: 'expired' };
	if (!statusResponse.ok) {
		throw new JellyfinUnavailableError(`QuickConnect status ${statusResponse.status}`);
	}
	const status = (await statusResponse.json()) as { Authenticated?: boolean };
	if (!status.Authenticated) return { status: 'pending' };

	const exchange = await jellyfinRequest(server, '/Users/AuthenticateWithQuickConnect', {
		method: 'POST',
		body: JSON.stringify({ Secret: secret })
	});
	if (!exchange.ok) {
		throw new JellyfinUnavailableError(`QuickConnect exchange ${exchange.status}`);
	}
	const auth = (await exchange.json()) as { User?: { Id?: string; Name?: string } };
	if (!auth.User?.Id || !auth.User?.Name) {
		throw new JellyfinUnavailableError('Malformed QuickConnect exchange');
	}

	// Identity only: any AccessToken in the response is discarded here.
	return {
		status: 'ready',
		value: {
			serverId: server.id,
			serverUserId: auth.User.Id,
			username: auth.User.Name
		}
	};
}

/**
 * Username + password against the server, for providers that would rather
 * verify credentials than run a device-code flow. Returns identity only; the
 * token is discarded. Not wired to a route yet.
 */
export async function authenticateJellyfinUser(
	server: MediaBrowserServerRecord,
	username: string,
	password: string
): Promise<{ userId: string; name: string } | null> {
	const response = await jellyfinRequest(server, '/Users/AuthenticateByName', {
		method: 'POST',
		body: JSON.stringify({ Username: username, Pw: password })
	});
	if (response.status === 401) return null;
	if (!response.ok) {
		throw new JellyfinUnavailableError(`AuthenticateByName ${response.status}`);
	}
	const body = (await response.json()) as { User?: { Id?: string; Name?: string } };
	if (!body.User?.Id || !body.User?.Name) return null;
	return { userId: body.User.Id, name: body.User.Name };
}
