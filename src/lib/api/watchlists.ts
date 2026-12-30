import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from './client.js';
import type {
	WatchlistAccount,
	WatchlistOverview,
	WatchlistProviderId,
	WatchlistSyncResult
} from '#lib/shared/watchlists.js';

const BASE = '/api/user/watchlists';

export interface WatchlistLinkStart {
	handle: string;
	authUrl: string;
	expiresAt: number;
	userCode?: string;
	pollSeconds: number;
}

export function getWatchlists() {
	return apiGet<WatchlistOverview>(BASE);
}

export function startWatchlistLink(provider: WatchlistProviderId) {
	return apiPost<WatchlistLinkStart>(`${BASE}/link`, { provider });
}

export async function pollWatchlistLink(provider: WatchlistProviderId, handle: string) {
	const { outcome } = await apiPut<{ outcome: 'pending' | 'expired' | 'linked' }>(`${BASE}/link`, {
		provider,
		handle
	});
	return outcome;
}

export function updateWatchlist(
	id: string,
	changes: {
		enabled?: boolean;
		requestMovies?: boolean;
		requestSeries?: boolean;
		requestExisting?: true;
	}
) {
	return apiPatch<{ success: boolean }>(`${BASE}/${id}`, changes);
}

export function syncWatchlist(id: string) {
	return apiPost<WatchlistSyncResult>(`${BASE}/${id}/sync`);
}

export function unlinkWatchlist(id: string) {
	return apiDelete<{ success: boolean }>(`${BASE}/${id}`);
}

const ofUser = (userId: string) => `/api/settings/users/${userId}/watchlists`;

/** Admin only: the watchlists another user linked. */
export function getUserWatchlists(userId: string) {
	return apiGet<{ accounts: WatchlistAccount[] }>(ofUser(userId));
}

export function updateUserWatchlist(
	userId: string,
	id: string,
	changes: { enabled?: boolean; requestMovies?: boolean; requestSeries?: boolean }
) {
	return apiPatch<{ success: boolean }>(`${ofUser(userId)}/${id}`, changes);
}
