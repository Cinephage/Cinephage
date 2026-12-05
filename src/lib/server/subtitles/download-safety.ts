/**
 * SSRF gate for subtitle downloads.
 *
 * The download route forwards the provider's URL fields verbatim, and several
 * providers fetch them with a bare `fetch` (SubDL treats an http(s)
 * `providerSubtitleId` as the URL; SuperSubtitles prefers `downloadUrl`). The
 * fields are attacker-influenced twice over: a request body may supply them,
 * and a compromised provider can return them in search results. Screen the
 * value the provider will actually fetch before it is fetched.
 */
import { resolveAndValidateUrl, UnsafeUrlError } from '#lib/server/http/ssrf-protection.js';
import type { SubtitleSearchResult } from './types.js';

function httpUrl(value: string | null | undefined): string | null {
	if (typeof value !== 'string' || value.length === 0) return null;
	return /^https?:\/\//i.test(value) ? value : null;
}

/**
 * Throws `UnsafeUrlError` when the URL a provider would download resolves to a
 * private/reserved address or is otherwise outside the SSRF policy. Non-http
 * provider tokens (ids, opaque handles) pass through untouched.
 */
export async function assertSubtitleDownloadUrlSafe(
	result: Pick<SubtitleSearchResult, 'downloadUrl' | 'providerSubtitleId'>
): Promise<void> {
	const candidate = httpUrl(result.downloadUrl) ?? httpUrl(result.providerSubtitleId);
	if (!candidate) return;

	const safety = await resolveAndValidateUrl(candidate);
	if (!safety.safe) {
		throw new UnsafeUrlError(`Unsafe subtitle download URL: ${safety.reason ?? 'rejected'}`);
	}
}
