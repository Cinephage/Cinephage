import type { PageServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';
import { createChildLogger } from '#lib/logging/index.js';

import { activityService } from '#lib/server/activity/index.js';
import {
	getDashboardStats,
	getRecentlyAdded,
	getMissingAlbums,
	getMissingEpisodes
} from '#lib/server/dashboard/queries.js';
import { getUpcomingItems } from '#lib/server/calendar/queries.js';
import { getUserPreference } from '#lib/server/preferences/user-preferences.js';
import { getInstallCountStatus } from '#lib/server/install-count/InstallCountService.js';
import { getSetupState } from '#lib/server/setup/setup-state.js';
import type { DashboardStats } from '#lib/types/dashboard.js';

import { withBase } from '#lib/paths.js';
const logger = createChildLogger({ module: 'HomePage', logDomain: 'system' });

export const load: PageServerLoad = async ({ locals }) => {
	// The dashboard is an operations view (queue, activity, missing episodes);
	// viewer accounts land on the shared library instead.
	if (locals.user?.role !== 'admin') {
		throw redirect(302, withBase('/library/movies'));
	}
	try {
		// Fetch critical stats immediately (blocks SSR)
		const [stats, setupState, installCount] = await Promise.all([
			getDashboardStats(),
			getSetupState(),
			getInstallCountStatus()
		]);

		// Stream non-critical data using SvelteKit's streaming
		const recentlyAddedPromise = getRecentlyAdded().catch((error) => {
			logger.error(
				{ err: error, component: 'DashboardPage' },
				'[Dashboard] Error fetching recently added'
			);
			return { movies: [], series: [], albums: [] };
		});

		const missingEpisodesPromise = getMissingEpisodes().catch((error) => {
			logger.error(
				{ err: error, component: 'DashboardPage' },
				'[Dashboard] Error fetching missing episodes'
			);
			return [];
		});

		const missingAlbumsPromise = getMissingAlbums().catch((error) => {
			logger.error(
				{ err: error, component: 'DashboardPage' },
				'[Dashboard] Error fetching missing albums'
			);
			return [];
		});

		const activityPromise = activityService
			.getActivities(
				{ status: 'all', mediaType: 'all', protocol: 'all' },
				{ field: 'time', direction: 'desc' },
				{ limit: 18, offset: 0 },
				'history'
			)
			.then((result) => result.activities)
			.catch((error) => {
				logger.error(
					{ err: error, component: 'DashboardPage' },
					'[Dashboard] Error fetching activity'
				);
				return [];
			});

		const upcomingPromise = getUserPreference(locals.user!.id, 'calendar')
			.catch(() => ({
				upcomingShowNonLibrary: true,
				excludeAdult: false,
				certifications: [] as string[]
			}))
			.then((prefs) =>
				getUpcomingItems(7, prefs.upcomingShowNonLibrary, prefs.excludeAdult, prefs.certifications)
			)
			.catch((error) => {
				logger.error(
					{ err: error, component: 'DashboardPage' },
					'[Dashboard] Error fetching upcoming items'
				);
				return [];
			});

		return {
			setupPending: setupState.status === 'pending',
			// Null once an administrator answered.
			installCountQuestion: installCount.enabled === null ? installCount.payload : null,
			stats,
			recentlyAdded: recentlyAddedPromise,
			missingEpisodes: missingEpisodesPromise,
			missingAlbums: missingAlbumsPromise,
			recentActivity: activityPromise,
			upcoming: upcomingPromise
		};
	} catch (error) {
		logger.error(
			{ err: error, component: 'DashboardPage' },
			'[Dashboard] Error loading dashboard data'
		);
		return {
			setupPending: false,
			stats: {
				movies: {
					total: 0,
					withFile: 0,
					missing: 0,
					inCinemas: 0,
					unreleased: 0,
					unmonitoredMissing: 0,
					monitored: 0
				},
				series: { total: 0, monitored: 0 },
				albums: { total: 0, withFile: 0, missing: 0, monitored: 0 },
				episodes: {
					total: 0,
					withFile: 0,
					missing: 0,
					unaired: 0,
					unmonitoredMissing: 0,
					monitored: 0
				},
				tracks: { total: 0, withFile: 0, missing: 0, unmonitoredMissing: 0 },
				activeDownloads: 0,
				queuedDownloads: 0,
				stalledDownloads: 0,
				pausedDownloads: 0,
				downloadSpeedBytes: 0,
				downloadAvgProgress: 0,
				movingDownloads: 0,
				completedDownloadsLast24h: 0,
				unmatchedFiles: 0,
				missingRootFolders: 0,
				storage: {
					movieBytes: 0,
					tvBytes: 0,
					musicBytes: 0,
					totalBytes: 0,
					freeBytes: 0
				},
				config: {
					indexerCount: 0,
					downloadClientCount: 0,
					rootFolderCount: 0,
					tmdbConfigured: false
				}
			} satisfies DashboardStats,
			recentlyAdded: { movies: [], series: [], albums: [] },
			missingEpisodes: [],
			missingAlbums: [],
			recentActivity: [],
			upcoming: []
		};
	}
};
