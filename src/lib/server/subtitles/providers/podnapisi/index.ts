/**
 * Podnapisi Provider Module
 *
 * The Slovenian subtitle database, served from slo-podnapisi.net: Slovenian,
 * Croatian and English subtitles, no API key.
 */

import { PodnapisiProvider } from './PodnapisiProvider';
import type { ProviderInfo } from '../registry';

export { PodnapisiProvider } from './PodnapisiProvider';

/** The site's own language selector carries exactly these three. */
const PODNAPISI_LANGUAGES = ['sl', 'hr', 'en'];

/**
 * Provider information for auto-registration
 */
export const PROVIDER_INFO: ProviderInfo = {
	implementation: 'podnapisi',
	providerClass: PodnapisiProvider,
	definition: {
		implementation: 'podnapisi',
		name: 'Podnapisi',
		description:
			'Slovenian subtitle database (Slovenian, Croatian and English) with no API key requirement.',
		website: 'https://en.slo-podnapisi.net',
		requiresApiKey: false,
		requiresCredentials: false,
		accessType: 'free',
		supportedLanguages: PODNAPISI_LANGUAGES,
		supportsHashSearch: false,
		features: ['European languages', 'No API key required'],
		settings: []
	}
};
