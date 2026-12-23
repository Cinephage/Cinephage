/**
 * Trakt: public lists for smart lists, and the watchlist of users who linked
 * their account.
 *
 * Trakt gives every installation its own limits through an application the
 * admin registers there. Its client id is enough for public lists; linking an
 * account uses the device flow, because an installation has no fixed address
 * Trakt could send people back to.
 */

import { inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { decryptSettingValue, encryptSettingValue } from '#lib/server/settings/secretSettings.js';

const API = 'https://api.trakt.tv';
const AUTH = 'https://auth.trakt.tv';
const REQUEST_TIMEOUT_MS = 20_000;
/** Trakt lowers a limit that is too high instead of refusing it. */
const PAGE_SIZE = 250;
const MAX_PAGES = 100;

const CLIENT_ID_KEY = 'trakt_client_id';
const CLIENT_SECRET_KEY = 'trakt_client_secret';

export interface TraktApp {
	clientId: string;
	clientSecret: string | null;
}

export interface TraktTokens {
	accessToken: string;
	refreshToken: string | null;
	expiresAt: string;
}

export interface TraktDeviceCode {
	deviceCode: string;
	userCode: string;
	verificationUrl: string;
	intervalSeconds: number;
	expiresInSeconds: number;
}

export type TraktDevicePoll =
	{ status: 'pending' } | { status: 'refused' } | { status: 'approved'; tokens: TraktTokens };

export interface TraktTitle {
	title: string;
	year: number | null;
	ids: { trakt: number; slug?: string; imdb?: string | null; tmdb?: number | null };
	overview?: string | null;
	rating?: number;
	votes?: number;
	language?: string | null;
}

export interface TraktListItem {
	type: 'movie' | 'show';
	title: TraktTitle;
}

/** Trakt answered something else than what was asked. */
export class TraktError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
		this.name = 'TraktError';
	}
}

export async function getTraktApp(): Promise<TraktApp | null> {
	const rows = await db
		.select()
		.from(settings)
		.where(inArray(settings.key, [CLIENT_ID_KEY, CLIENT_SECRET_KEY]));
	const value = (key: string) =>
		decryptSettingValue(key, rows.find((row) => row.key === key)?.value)?.trim() || null;
	const clientId = value(CLIENT_ID_KEY);
	return clientId ? { clientId, clientSecret: value(CLIENT_SECRET_KEY) } : null;
}

/** An empty client id removes the application. A null secret keeps the stored one. */
export async function saveTraktApp(clientId: string, clientSecret: string | null): Promise<void> {
	if (!clientId) {
		await db.delete(settings).where(inArray(settings.key, [CLIENT_ID_KEY, CLIENT_SECRET_KEY]));
		return;
	}
	const entries: [string, string][] = [[CLIENT_ID_KEY, clientId]];
	if (clientSecret) entries.push([CLIENT_SECRET_KEY, clientSecret]);
	for (const [key, plain] of entries) {
		const value = encryptSettingValue(key, plain);
		await db
			.insert(settings)
			.values({ key, value })
			.onConflictDoUpdate({ target: settings.key, set: { value } });
	}
}

function toTokens(body: {
	access_token: string;
	refresh_token?: string;
	expires_in?: number;
}): TraktTokens {
	return {
		accessToken: body.access_token,
		refreshToken: body.refresh_token ?? null,
		expiresAt: new Date(Date.now() + (body.expires_in ?? 86_400) * 1000).toISOString()
	};
}

export class TraktClient {
	constructor(private readonly app: TraktApp) {}

	private authPost(path: string, body: Record<string, string>): Promise<Response> {
		return fetch(`${AUTH}${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
			body: JSON.stringify({
				client_id: this.app.clientId,
				...(this.app.clientSecret ? { client_secret: this.app.clientSecret } : {}),
				...body
			}),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
	}

	async requestDeviceCode(): Promise<TraktDeviceCode> {
		const response = await this.authPost('/oauth/device/code', {});
		if (!response.ok) {
			throw new TraktError(`Trakt refused to start the link (${response.status})`, response.status);
		}
		const body = (await response.json()) as {
			device_code: string;
			user_code: string;
			verification_url: string;
			interval?: number;
			expires_in?: number;
		};
		return {
			deviceCode: body.device_code,
			userCode: body.user_code,
			verificationUrl: body.verification_url,
			intervalSeconds: body.interval ?? 5,
			expiresInSeconds: body.expires_in ?? 600
		};
	}

	async pollDeviceToken(deviceCode: string): Promise<TraktDevicePoll> {
		const response = await this.authPost('/oauth/device/token', {
			// Trakt's own name for it, then the one of the OAuth standard.
			code: deviceCode,
			device_code: deviceCode,
			grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
		});
		if (response.ok) return { status: 'approved', tokens: toTokens(await response.json()) };

		const error = ((await response.json().catch(() => null)) as { error?: string } | null)?.error;
		if (error === 'authorization_pending' || error === 'slow_down' || response.status === 429) {
			return { status: 'pending' };
		}
		// 404 unknown code, 409 already used, 410 expired, 418 denied.
		if (
			error === 'access_denied' ||
			error === 'expired_token' ||
			error === 'invalid_grant' ||
			[404, 409, 410, 418].includes(response.status)
		) {
			return { status: 'refused' };
		}
		// Trakt says "not approved yet" with a 400 and no body.
		if (response.status === 400 && !error) return { status: 'pending' };
		throw new TraktError(`Trakt refused the link (${error ?? response.status})`, response.status);
	}

	/**
	 * Trades a refresh token for new tokens, or null when Trakt no longer accepts
	 * it. A refresh token works once: the caller has to keep the new one.
	 */
	async refresh(refreshToken: string): Promise<TraktTokens | null> {
		const response = await this.authPost('/oauth/token', {
			refresh_token: refreshToken,
			redirect_uri: 'urn:ietf:wg:oauth:2.0:oob',
			grant_type: 'refresh_token'
		});
		if (response.ok) return toTokens(await response.json());
		if (response.status === 400 || response.status === 401) return null;
		throw new TraktError(`Trakt token refresh returned ${response.status}`, response.status);
	}

	async revoke(accessToken: string): Promise<void> {
		await this.authPost('/oauth/revoke', { token: accessToken });
	}

	/** Throws when Trakt does not accept the client id. */
	async check(): Promise<void> {
		await this.get('/movies/trending?limit=1');
	}

	async getUsername(accessToken: string): Promise<string | null> {
		const { body } = await this.get<{ user?: { username?: string } }>(
			'/users/settings',
			accessToken
		);
		return body.user?.username ?? null;
	}

	/** The movies and shows on the watchlist of the account behind the token. */
	async getOwnWatchlist(accessToken: string): Promise<TraktListItem[]> {
		return [
			...(await this.getItems('/users/me/watchlist/movies', accessToken)),
			...(await this.getItems('/users/me/watchlist/shows', accessToken))
		];
	}

	/** Movies and shows of a list; its seasons, episodes and people are left out. */
	async getItems(path: string, accessToken?: string): Promise<TraktListItem[]> {
		const items: TraktListItem[] = [];
		for (let page = 1; page <= MAX_PAGES; page++) {
			const { body, headers } = await this.get<
				{ type?: string; movie?: TraktTitle; show?: TraktTitle }[]
			>(`${path}?extended=full&page=${page}&limit=${PAGE_SIZE}`, accessToken);
			for (const entry of body) {
				if (entry.type === 'movie' && entry.movie)
					items.push({ type: 'movie', title: entry.movie });
				else if (entry.type === 'show' && entry.show)
					items.push({ type: 'show', title: entry.show });
			}
			// Without this header the whole list came at once.
			const pageCount = Number(headers.get('x-pagination-page-count') ?? 1);
			if (body.length === 0 || page >= pageCount) break;
		}
		return items;
	}

	private async get<T>(path: string, accessToken?: string): Promise<{ body: T; headers: Headers }> {
		const response = await fetch(`${API}${path}`, {
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': 'Cinephage',
				'trakt-api-version': '2',
				'trakt-api-key': this.app.clientId,
				...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
			},
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
		if (!response.ok) {
			throw new TraktError(`Trakt returned ${response.status}`, response.status);
		}
		return { body: (await response.json()) as T, headers: response.headers };
	}
}
