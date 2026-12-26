import type { PageServerLoad } from './$types.js';
import { getRequestSettingsService } from '#lib/server/requests/RequestSettingsService.js';

export const load: PageServerLoad = async ({ locals }) => {
	// Anonymous page requests never reach here (hooks redirect to /login);
	// this carries the role through for the page's mode switch, and whether
	// to offer the "mine / all" choice (the API enforces it either way).
	const role = locals.user?.role ?? 'user';
	const settings = await getRequestSettingsService().getRequestSettings();
	return {
		role,
		canSeeAll: role !== 'admin' && settings.viewersSeeAllRequests
	};
};
