/** Resolve the display language for guide data from the request and instance settings. */

import { normalizeLanguageTag } from '#lib/server/languages/normalize.js';
import { getLanguageSettingsService } from '#lib/server/subtitles/services/LanguageSettingsService.js';

/**
 * Order: explicit `?lang=` (canonicalized; region/script preserved so `pt-BR`
 * can beat a bare `pt`) → the instance `language_settings` metadata locale →
 * null (plain columns). Invalid input is ignored, never an error.
 */
export async function resolveGuideLanguageTag(url: URL): Promise<string | null> {
	const raw = url.searchParams.get('lang');
	if (raw && raw.trim()) {
		const tag = normalizeLanguageTag(raw);
		return tag === 'und' ? null : tag;
	}
	try {
		const settings = await getLanguageSettingsService().get();
		const tag = normalizeLanguageTag(settings.metadataLocale);
		return tag === 'und' ? null : tag;
	} catch {
		return null;
	}
}
