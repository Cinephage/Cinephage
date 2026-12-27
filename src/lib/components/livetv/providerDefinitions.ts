import type { LiveTvProviderType } from '#lib/types/livetv.js';
import * as m from '#lib/paraglide/messages.js';

/**
 * Live TV Provider Definition
 * Metadata for each supported provider type
 */
export interface LiveTvProviderDefinition {
	/** Provider type identifier */
	id: LiveTvProviderType;

	/** Display name */
	name: string;

	/** Description of the provider type */
	description: string;

	/** Icon name (from @lucide/svelte) */
	icon: 'Tv' | 'Radio' | 'List' | 'Globe';

	/** Whether authentication is required */
	requiresAuth: boolean;

	/** Authentication method description */
	authDescription: string;

	/** Features supported by this provider */
	features: {
		supportsEpg: boolean;
		supportsArchive: boolean;
		supportsCategories: boolean;
		supportsAutoRefresh: boolean;
	};
}

/**
 * Available Live TV provider definitions
 */
export const providerDefinitions: LiveTvProviderDefinition[] = [
	{
		id: 'stalker',
		name: 'Stalker Portal',
		get description() {
			return m.livetv_provider_desc_stalker();
		},
		icon: 'Tv',
		requiresAuth: true,
		get authDescription() {
			return m.livetv_form_stalker_macAddressLabel();
		},
		features: {
			supportsEpg: true,
			supportsArchive: true,
			supportsCategories: true,
			supportsAutoRefresh: false
		}
	},
	{
		id: 'xstream',
		name: 'XStream Codes',
		get description() {
			return m.livetv_provider_desc_xstream();
		},
		icon: 'Radio',
		requiresAuth: true,
		get authDescription() {
			return m.livetv_provider_auth_password();
		},
		features: {
			supportsEpg: true,
			supportsArchive: true,
			supportsCategories: true,
			supportsAutoRefresh: false
		}
	},
	{
		id: 'm3u',
		get name() {
			return m.livetv_provider_name_m3u();
		},
		get description() {
			return m.livetv_provider_desc_m3u();
		},
		icon: 'List',
		requiresAuth: false,
		get authDescription() {
			return m.livetv_provider_auth_none();
		},
		features: {
			supportsEpg: true,
			supportsArchive: false,
			supportsCategories: true,
			supportsAutoRefresh: true
		}
	},
	{
		id: 'cinephage-iptv',
		name: 'Cinephage IPTV',
		get description() {
			return m.livetv_provider_desc_cinephage_iptv();
		},
		icon: 'Globe',
		requiresAuth: false,
		get authDescription() {
			return m.livetv_provider_auth_automatic();
		},
		features: {
			supportsEpg: true,
			supportsArchive: false,
			supportsCategories: true,
			supportsAutoRefresh: false
		}
	},
	{
		id: 'cinephage-live',
		name: 'Cinephage Live',
		get description() {
			return m.livetv_provider_desc_cinephage_live();
		},
		icon: 'Tv',
		requiresAuth: false,
		get authDescription() {
			return m.livetv_provider_auth_automatic();
		},
		features: {
			supportsEpg: true,
			supportsArchive: false,
			supportsCategories: true,
			supportsAutoRefresh: false
		}
	}
];

/**
 * Get provider definition by ID
 */
export function getProviderDefinition(
	id: LiveTvProviderType
): LiveTvProviderDefinition | undefined {
	return providerDefinitions.find((d) => d.id === id);
}

/**
 * Get default provider (first in list)
 */
export function getDefaultProvider(): LiveTvProviderDefinition {
	return providerDefinitions[0];
}
