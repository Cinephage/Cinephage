import * as m from '#lib/paraglide/messages.js';

/**
 * Normalize download client errors into user-friendly messages for UI surfaces.
 */
export function toFriendlyDownloadClientError(error?: string | null): string {
	const raw = (error ?? '').trim();
	if (!raw) {
		return m.downloadClients_error_failed();
	}

	const msg = raw.toLowerCase();

	if (msg.includes('validation failed')) {
		return m.downloadClients_error_review();
	}

	if (
		msg.includes('authentication failed') ||
		msg.includes('invalid credentials') ||
		msg.includes('wrong api key') ||
		msg.includes('api key') ||
		msg.includes('unauthorized') ||
		msg.includes('forbidden')
	) {
		return m.downloadClients_error_auth();
	}

	if (msg.includes('timed out') || msg.includes('timeout') || msg.includes('aborterror')) {
		return m.downloadClients_error_timeout();
	}

	if (
		msg.includes('fetch failed') ||
		msg.includes('failed to connect') ||
		msg.includes('econnrefused') ||
		msg.includes('enotfound') ||
		msg.includes('ehostunreach') ||
		msg.includes('network error')
	) {
		return m.downloadClients_error_unreachable();
	}

	if (msg.includes('404') || (msg.includes('not found') && msg.includes('api'))) {
		return m.downloadClients_error_notFound();
	}

	if (
		msg.includes('500') ||
		msg.includes('502') ||
		msg.includes('503') ||
		msg.includes('504') ||
		msg.includes('bad gateway')
	) {
		return m.downloadClients_error_serverError();
	}

	if (msg.includes('download client not found')) {
		return m.downloadClients_error_gone();
	}

	return raw;
}
