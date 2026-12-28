import type { LiveTvProviderType } from '#lib/types/livetv.js';
import * as m from '#lib/paraglide/messages.js';

function extractHttpStatus(raw: string): number | null {
	const match = raw.match(/\bHTTP\s+(\d{3})\b/i) ?? raw.match(/\b(\d{3})\b/);
	if (!match) return null;
	const status = Number.parseInt(match[1], 10);
	return Number.isFinite(status) ? status : null;
}

function getProviderLabel(providerType?: LiveTvProviderType): string {
	switch (providerType) {
		case 'm3u':
			return m.livetv_error_label_playlist();
		case 'xstream':
			return m.livetv_error_label_xstream();
		case 'stalker':
			return m.livetv_error_label_stalker();
		case 'cinephage-live':
			return m.livetv_error_label_cinephage();
		default:
			return m.livetv_error_label_provider();
	}
}

/**
 * Normalize Live TV test errors into user-friendly messages for UI surfaces.
 */
export function toFriendlyLiveTvTestError(
	error?: string | null,
	providerType?: LiveTvProviderType
): string {
	const raw = (error ?? '').trim();
	if (!raw) {
		return m.livetv_error_failed();
	}

	const msg = raw.toLowerCase();
	const providerLabel = getProviderLabel(providerType);
	const status = extractHttpStatus(raw);

	if (msg.includes('account not found')) {
		return m.livetv_error_accountGone();
	}

	if (
		msg.includes('timed out') ||
		msg.includes('timeout') ||
		msg.includes('aborterror') ||
		msg.includes('request timed out')
	) {
		return m.livetv_error_timeout({ provider: providerLabel });
	}

	if (
		msg.includes('fetch failed') ||
		msg.includes('failed to fetch') ||
		msg.includes('failed to connect') ||
		msg.includes('econnrefused') ||
		msg.includes('enotfound') ||
		msg.includes('ehostunreach') ||
		msg.includes('network error')
	) {
		return m.livetv_error_unreachable({ provider: providerLabel });
	}

	if (
		msg.includes('authentication failed') ||
		msg.includes('invalid credentials') ||
		msg.includes('unauthorized') ||
		msg.includes('forbidden')
	) {
		return m.livetv_error_auth();
	}

	if (status === 401 || status === 403) {
		return m.livetv_error_authPermissions();
	}

	if (status === 404) {
		if (providerType === 'm3u') {
			return m.livetv_error_playlistNotFound();
		}
		return m.livetv_error_endpointNotFound();
	}

	if (status !== null && status >= 500) {
		return m.livetv_error_serverError({ provider: providerLabel, status });
	}

	if (providerType === 'm3u' && msg.includes('no m3u url or file content')) {
		return m.livetv_error_noPlaylist();
	}

	if (providerType === 'm3u' && msg.includes('empty xmltv response')) {
		return m.livetv_error_epgEmpty();
	}

	if (providerType === 'm3u' && msg.includes('invalid xmltv')) {
		return m.livetv_error_epgInvalid();
	}

	return raw;
}
