import type { PageServerLoad } from './$types';
import { getEpgScheduler } from '#lib/server/livetv/epg/index.js';
import { getRecordingSettings } from '#lib/server/livetv/recording/settings.js';

export const load: PageServerLoad = async () => {
	const epgStatus = getEpgScheduler().getStatus();
	return {
		epgSettings: {
			syncIntervalHours: epgStatus.syncIntervalHours,
			retentionHours: epgStatus.retentionHours
		},
		recordingSettings: getRecordingSettings()
	};
};
