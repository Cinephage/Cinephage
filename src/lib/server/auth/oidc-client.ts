/**
 * Thin wrapper over openid-client for the sign-in plugin: provider
 * discovery (cached), the authorization URL, and the code exchange with
 * ID-token validation (iss, aud, exp, nonce) plus PKCE and state checks.
 */

import { createHash } from 'node:crypto';
import * as client from 'openid-client';
import { AUTH_BASE_PATH } from '#lib/auth/config.js';
import { getAuthBaseURL } from './secret.js';
import { joinUrlPath, withBase } from '#lib/paths.js';
import type { OidcConfig } from './oidc-config.js';

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const SCOPES = 'openid profile email';

let cached: { key: string; config: client.Configuration; expiresAt: number } | null = null;

/**
 * The redirect URI registered at the provider, derived like better-auth's base
 * URL (origin plus BASE_PATH when the build has one).
 */
export function getOidcRedirectUri(): string {
	return joinUrlPath(getAuthBaseURL(), withBase(`${AUTH_BASE_PATH}/oidc/callback`));
}

function cacheKey(config: OidcConfig): string {
	return createHash('sha256')
		.update(`${config.issuerUrl}\n${config.clientId}\n${config.clientSecret ?? ''}`)
		.digest('hex');
}

/** Test hook and settings-save hook: forget the discovered provider. */
export function resetOidcDiscoveryCache(): void {
	cached = null;
}

export async function getProviderConfiguration(config: OidcConfig): Promise<client.Configuration> {
	const key = cacheKey(config);
	if (cached && cached.key === key && Date.now() < cached.expiresAt) {
		return cached.config;
	}

	const issuer = new URL(config.issuerUrl);
	// A plain-http issuer only works when the admin configured one on purpose
	// (e.g. a LAN-only provider); openid-client refuses http by default.
	const insecure = issuer.protocol === 'http:';
	const discovered = await client.discovery(
		issuer,
		config.clientId,
		config.clientSecret ?? undefined,
		config.clientSecret ? undefined : client.None(),
		insecure ? { execute: [client.allowInsecureRequests] } : undefined
	);

	cached = { key, config: discovered, expiresAt: Date.now() + DISCOVERY_TTL_MS };
	return discovered;
}

export interface OidcFlowSecrets {
	state: string;
	nonce: string;
	codeVerifier: string;
}

export async function buildAuthorizationRequest(
	provider: client.Configuration
): Promise<{ url: URL; secrets: OidcFlowSecrets }> {
	const secrets: OidcFlowSecrets = {
		state: client.randomState(),
		nonce: client.randomNonce(),
		codeVerifier: client.randomPKCECodeVerifier()
	};
	const url = client.buildAuthorizationUrl(provider, {
		redirect_uri: getOidcRedirectUri(),
		scope: SCOPES,
		state: secrets.state,
		nonce: secrets.nonce,
		code_challenge: await client.calculatePKCECodeChallenge(secrets.codeVerifier),
		code_challenge_method: 'S256'
	});
	return { url, secrets };
}

/**
 * Exchange the callback's code and return the verified claims: the ID
 * token's, merged with userinfo (some providers only put groups or the
 * picture there). The ID token's `sub` is authoritative.
 */
export async function exchangeCallback(
	provider: client.Configuration,
	callbackQuery: URLSearchParams,
	secrets: OidcFlowSecrets
): Promise<Record<string, unknown>> {
	// The token request's redirect_uri is derived from this URL, so build it
	// from the registered redirect URI rather than the (possibly proxied)
	// request URL.
	const currentUrl = new URL(getOidcRedirectUri());
	currentUrl.search = callbackQuery.toString();

	const tokens = await client.authorizationCodeGrant(provider, currentUrl, {
		pkceCodeVerifier: secrets.codeVerifier,
		expectedState: secrets.state,
		expectedNonce: secrets.nonce,
		idTokenExpected: true
	});
	const idClaims = tokens.claims();
	if (!idClaims) throw new Error('The provider returned no ID token.');

	let userInfo: Record<string, unknown> = {};
	if (provider.serverMetadata().userinfo_endpoint) {
		userInfo = await client.fetchUserInfo(provider, tokens.access_token, idClaims.sub);
	}
	return { ...userInfo, ...idClaims };
}
