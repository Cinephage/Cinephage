/**
 * Smart Lists Page - Server Load
 *
 * Every signed-in account sees its own lists; admins also see the shared ones.
 * A personal music list (source `user-listening`) is created on the first
 * visit so "Your list" lives in Smart Lists instead of a separate page.
 */

import type { PageServerLoad } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { error } from '@sveltejs/kit';

export const load: PageServerLoad = async ({ locals }) => {
	const user = locals.user;
	if (!user) {
		throw error(401, 'Authentication required');
	}

	const isAdmin = user.role === 'admin';
	const service = getSmartListService();
	await service.ensurePersonalMusicList(user.id);

	const lists = isAdmin
		? await service.getAllSmartLists()
		: await service.getAllSmartListsForUser(user.id);

	return {
		lists,
		isAdmin
	};
};
