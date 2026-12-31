import type { PageServerLoad } from './$types.js';
import { error } from '@sveltejs/kit';
import { getPersonalListPreview } from '#lib/server/music/personal-list.js';

/** "Your list": the signed-in user's read-only personal music preview. */
export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) throw error(401, 'Sign in to see your list');
	const preview = await getPersonalListPreview(locals.user.id);
	return { preview };
};
