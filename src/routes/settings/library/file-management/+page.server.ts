import type { PageServerLoad } from './$types';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { getSidecarSettings } from '#lib/server/library/sidecar/sidecarSettings.js';
import { skipsSongsAlreadyInLibrary } from '#lib/server/music/song-in-library.js';
import { getExtractionCacheManager } from '#lib/server/streaming/nzb/extraction/ExtractionCacheManager.js';

export const load: PageServerLoad = async () => {
	const settings = await getFileManagementSettings();
	const cacheManager = getExtractionCacheManager();
	const cacheStats = await cacheManager.getStats();
	return {
		settings,
		sidecarSettings: getSidecarSettings(),
		skipSongsAlreadyInLibrary: skipsSongsAlreadyInLibrary(),
		cacheStats: {
			fileCount: cacheStats.fileCount,
			totalSizeMB: Math.round(cacheStats.totalSizeBytes / 1024 / 1024),
			expiredCount: cacheStats.expiredCount
		}
	};
};
