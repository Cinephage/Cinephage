/** Loads the Live TV lineup, guide previews, and export URLs for the channels page. */

import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getRecoverableApiKeyByType } from '#lib/server/auth/api-keys.js';
import { requireAdminPage } from '#lib/server/auth/authorization.js';
import { channelLineupService } from '#lib/server/livetv/lineup/index.js';
import { channelCategoryService } from '#lib/server/livetv/categories/index.js';
import { getEpgService } from '#lib/server/livetv/epg/index.js';
import { getLiveTvExportBaseUrl, liveTvExportUrl } from '#lib/server/livetv/export-urls.js';
import { plexTunerAddress } from '#lib/server/livetv/hdhomerun.js';
import { logger } from '#lib/logging/index.js';

interface NowNextEntry {
	now: unknown;
	next: unknown;
}

async function getLiveTvPageData() {
	const [lineup, categories] = await Promise.all([
		channelLineupService.getLineup(),
		channelCategoryService.getCategories()
	]);

	const lineupChannelIds = lineup.map((item) => item.channelId);
	const epgNowNext: Record<string, NowNextEntry> = {};

	if (lineup.length > 0) {
		const epgService = getEpgService();
		const epgSourceMap = new Map<string, string>();

		for (const item of lineup) {
			const epgChannelId = item.epgSourceChannelId ?? item.channelId;
			epgSourceMap.set(item.channelId, epgChannelId);
		}

		const epgSourceIds = [...new Set(epgSourceMap.values())];
		const nowNextMap = epgService.getNowAndNext(epgSourceIds);

		for (const item of lineup) {
			const epgChannelId = epgSourceMap.get(item.channelId)!;
			const epgData = nowNextMap.get(epgChannelId);
			epgNowNext[item.channelId] = {
				now: epgData?.now ?? null,
				next: epgData?.next ?? null
			};
		}
	}

	return {
		lineup,
		categories,
		lineupChannelIds,
		epgNowNext
	};
}

export const load: PageServerLoad = async ({ request, locals, setHeaders }) => {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}
	requireAdminPage(locals);
	setHeaders({ 'Cache-Control': 'no-store' });

	try {
		const [streamingKey, baseUrl, liveTvData] = await Promise.all([
			getRecoverableApiKeyByType('streaming', locals.user.id),
			getLiveTvExportBaseUrl(request),
			getLiveTvPageData()
		]);

		return {
			exportUrls: {
				tuner: streamingKey ? plexTunerAddress(baseUrl, streamingKey) : null,
				m3u: liveTvExportUrl(baseUrl, '/api/livetv/playlist.m3u', streamingKey),
				epg: liveTvExportUrl(baseUrl, '/api/livetv/epg.xml', streamingKey)
			},
			...liveTvData
		};
	} catch (err) {
		logger.error(
			{ err, component: 'LiveTvChannelsPage', logDomain: 'livetv' },
			'Error loading Live TV channels page'
		);
		return {
			exportUrls: null,
			lineup: [],
			categories: [],
			lineupChannelIds: [],
			epgNowNext: {},
			error: 'Failed to load streaming API key'
		};
	}
};
