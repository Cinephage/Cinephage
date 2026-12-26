import type { LayoutServerLoad } from './$types';
import { getManagedApiKeysForRequest } from '#lib/server/auth/index.js';
import { error } from '@sveltejs/kit';
import { createChildLogger } from '#lib/logging/index.js';

import { getSystemSettingsService } from '#lib/server/settings/SystemSettingsService.js';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { getMetadataProviderConfig } from '#lib/server/metadata/provider-settings.js';
import { isArrCompatEnabled } from '#lib/server/arr/arrCompatSettings.js';
<<<<<<< HEAD
=======
import { getMailServerPublic } from '#lib/server/settings/mail-server.js';
import { getInstallCountStatus } from '#lib/server/install-count/InstallCountService.js';
>>>>>>> 977e22eb0 (feat(system): count installs anonymously, once a week and only with consent)
import { getTraktApp } from '#lib/server/trakt/TraktClient.js';

const logger = createChildLogger({ module: 'SystemSettingsLayout', logDomain: 'system' });

export const load: LayoutServerLoad = async ({ request, locals }) => {
	// Require authentication
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}

	try {
		const { mainApiKey, streamingApiKey } = await getManagedApiKeysForRequest(request.headers);

		// Get external URL setting
		const settingsService = getSystemSettingsService();
		const externalUrl = await settingsService.getExternalUrl();

		// Get TMDB status
		const apiKeySetting = await db.query.settings.findFirst({
			where: eq(settings.key, 'tmdb_api_key')
		});

		// TheTVDB carries the broadcast air time TMDB has no field for, so the
		// settings page needs to know whether that key exists.
		const tvdbApiKeySetting = await db.query.settings.findFirst({
			where: eq(settings.key, 'tvdb_api_key')
		});

		// OMDb is how the 'imdb' episode ordering reads IMDb's numbering.
		const omdbApiKeySetting = await db.query.settings.findFirst({
			where: eq(settings.key, 'omdb_api_key')
		});

		const traktApp = await getTraktApp();

		const metadataConfig = await getMetadataProviderConfig();

		const installCount = await getInstallCountStatus();

		return {
			installCount,
			mainApiKey,
			streamingApiKey,
			externalUrl,
			arrCompatEnabled: isArrCompatEnabled(),
			tmdb: {
				hasApiKey: !!apiKeySetting,
				configured: !!apiKeySetting
			},
			metadataProviders: {
				animeEnrichmentEnabled: metadataConfig.animeEnrichmentEnabled
			},
			tvdb: {
				hasApiKey: Boolean(tvdbApiKeySetting?.value)
			},
			omdb: {
				hasApiKey: Boolean(omdbApiKeySetting?.value)
			},
			trakt: {
				clientId: traktApp?.clientId ?? '',
				hasClientSecret: Boolean(traktApp?.clientSecret)
			}
		};
	} catch (err) {
		logger.error({ err, component: 'SystemSettingsPage' }, 'Error loading system settings');
		return {
			installCount: null,
			mainApiKey: null,
			streamingApiKey: null,
			externalUrl: null,
			arrCompatEnabled: false,
			tmdb: { hasApiKey: false, configured: false },
			metadataProviders: {
				animeEnrichmentEnabled: true
			},
			tvdb: { hasApiKey: false },
			omdb: { hasApiKey: false },
			trakt: { clientId: '', hasClientSecret: false },
			error: 'Failed to load system settings'
		};
	}
};
