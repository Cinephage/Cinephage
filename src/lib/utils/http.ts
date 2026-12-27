import * as m from '#lib/paraglide/messages.js';

export async function readResponsePayload<T = unknown>(
	response: Response
): Promise<T | string | null> {
	const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';

	if (contentType.includes('application/json')) {
		return (await response.json().catch(() => null)) as T | null;
	}

	const text = await response.text().catch(() => '');
	const trimmed = text.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function getResponseErrorMessage(payload: unknown, fallback: string): string {
	if (!payload) {
		return fallback;
	}

	if (typeof payload === 'string') {
		if (
			(/authentication required/i.test(payload) || /unauthorized/i.test(payload)) &&
			!/api key required/i.test(payload)
		) {
			return m.errors_http_session();
		}

		if (/cross-site/i.test(payload) && /forbidden/i.test(payload)) {
			return m.errors_http_csrf();
		}

		if (/csrf/i.test(payload) || /origin/i.test(payload)) {
			return m.errors_http_csrf();
		}

		if (/FOREIGN KEY constraint failed/i.test(payload)) {
			return m.errors_http_staleFolder();
		}

		return payload;
	}

	if (typeof payload !== 'object') {
		return fallback;
	}

	const record = payload as Record<string, unknown>;
	const nestedData =
		record.data && typeof record.data === 'object'
			? (record.data as Record<string, unknown>)
			: null;

	const candidates = [
		record.error,
		record.message,
		nestedData?.error,
		nestedData?.message,
		nestedData?.rootFolderError,
		nestedData?.indexerError
	];

	for (const candidate of candidates) {
		if (typeof candidate === 'string' && candidate.trim().length > 0) {
			if (
				(/authentication required/i.test(candidate) || /unauthorized/i.test(candidate)) &&
				!/api key required/i.test(candidate)
			) {
				return m.errors_http_session();
			}

			if (
				/csrf/i.test(candidate) ||
				/cross-site/i.test(candidate) ||
				(/origin/i.test(candidate) && /forbidden/i.test(candidate))
			) {
				return m.errors_http_csrf();
			}

			if (/FOREIGN KEY constraint failed/i.test(candidate)) {
				return m.errors_http_staleFolder();
			}

			return candidate;
		}
	}

	return fallback;
}
