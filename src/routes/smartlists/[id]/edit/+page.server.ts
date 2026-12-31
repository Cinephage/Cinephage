/**
 * Edit Smart List Page - Server Load
 *
 * Admins edit every list; an owner may edit their own listening list's tuning.
 */

import type { PageServerLoad } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { db } from '#lib/server/db/index.js';
import { rootFolders, scoringProfiles } from '#lib/server/db/schema.js';
import { error } from '@sveltejs/kit';

export const load: PageServerLoad = async ({ locals, params }) => {
	const user = locals.user;
	if (!user) {
		throw error(401, 'Authentication required');
	}
	const isAdmin = user.role === 'admin';

	const service = getSmartListService();
	const list = await service.getSmartList(params.id);

	if (!list) {
		throw error(404, 'Smart list not found');
	}
	const isOwner = list.listSourceType === 'user-listening' && list.userId === user.id;
	if (!isAdmin && !isOwner) {
		// Do not reveal that someone else's list exists.
		throw error(404, 'Smart list not found');
	}

	const folders = await db.select().from(rootFolders);
	const profiles = await db.select().from(scoringProfiles);

	return {
		list,
		rootFolders: folders,
		scoringProfiles: profiles,
		isAdmin
	};
};
