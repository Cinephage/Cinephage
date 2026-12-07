/** Builds the base and endpoint URLs advertised by Live TV exports. */

import { joinUrlPath } from '#lib/paths.js';
import { getBaseUrlAsync } from '#lib/server/streaming/url.js';

export async function getLiveTvExportBaseUrl(request: Request): Promise<string> {
	const base = URL.parse(await getBaseUrlAsync(request));
	if (!base) return new URL(request.url).origin;

	base.username = '';
	base.password = '';
	base.search = '';
	base.hash = '';
	return base.href.replace(/\/+$/, '');
}

export function liveTvExportUrl(baseUrl: string, path: string, apiKey?: string | null): string {
	const url = new URL(joinUrlPath(baseUrl, path));
	if (apiKey) url.searchParams.set('api_key', apiKey);
	return url.href;
}
