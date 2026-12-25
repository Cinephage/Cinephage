/**
 * Addic7ed Provider Module
 *
 * Specialized TV show subtitle provider.
 */

import { Addic7edProvider } from './Addic7edProvider';
import { ADDIC7ED_LANGUAGES } from './pages';
import type { ProviderInfo } from '../registry';

export { Addic7edProvider } from './Addic7edProvider';

/**
 * Provider information for auto-registration
 */
export const PROVIDER_INFO: ProviderInfo = {
	implementation: 'addic7ed',
	providerClass: Addic7edProvider,
	definition: {
		implementation: 'addic7ed',
		name: 'Addic7ed',
		description: 'Specialized TV show subtitle provider with high-quality translations.',
		website: 'https://www.addic7ed.com',
		requiresApiKey: false,
		requiresCredentials: false,
		accessType: 'free-account',
		supportedLanguages: [...new Set(Object.values(ADDIC7ED_LANGUAGES))],
		supportsHashSearch: false,
		features: ['TV shows only', 'High quality', 'Quick releases'],
		settings: [
			{
				key: 'username',
				label: 'Username',
				type: 'string',
				required: false,
				description: 'Optional: For higher download limits'
			},
			{
				key: 'password',
				label: 'Password',
				type: 'string',
				required: false,
				description: 'Optional: Required if username is provided'
			}
		]
	}
};
