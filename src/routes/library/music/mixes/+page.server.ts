import type { PageServerLoad } from './$types.js';
import { loadMixCandidates, listMixes, readMixSettings } from '#lib/server/music/mixes/service.js';

/**
 * Today's mixes.
 *
 * The lists are small by construction (a handful of mixes of a few dozen tracks),
 * so unlike the library pages they are shipped whole: there is no window to page
 * through, and the whole point of the page is to read one.
 */
export const load: PageServerLoad = async ({ locals }) => {
	return {
		isAdmin: locals.user?.role === 'admin',
		mixes: listMixes(),
		settings: readMixSettings(),
		playableTracks: loadMixCandidates().length
	};
};
