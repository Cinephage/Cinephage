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
 * Throws `UnsafeUrlError` when `url` resolves to a private/reserved address or
 * is otherwise outside the SSRF policy. Used for any URL a provider is about
 * to fetch, including one discovered on a provider page.
 */
export async function assertSubtitleFetchUrlSafe(url: string): Promise<void> {
	const safety = await resolveAndValidateUrl(url);
	if (!safety.safe) {
		throw new UnsafeUrlError(`Unsafe subtitle download URL: ${safety.reason ?? 'rejected'}`);
	}
}

/**
 * Throws `UnsafeUrlError` when any URL field the provider might fetch resolves
 * to a private/reserved address. Non-http provider tokens (ids, opaque
 * handles) pass through untouched.
 *
 * Every http field is checked, not the first one: providers disagree about
 * precedence (SubDL and Subf2m prefer an http `providerSubtitleId` over
 * `downloadUrl`), so short-circuiting on `downloadUrl` let a request supply a
 * safe URL plus a hostile id and reach the hostile one.
 */
export async function assertSubtitleDownloadUrlSafe(
	result: Pick<SubtitleSearchResult, 'downloadUrl' | 'providerSubtitleId'>
): Promise<void> {
	for (const candidate of [httpUrl(result.downloadUrl), httpUrl(result.providerSubtitleId)]) {
		if (candidate) await assertSubtitleFetchUrlSafe(candidate);
	}
}
