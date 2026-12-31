/**
 * Edit Smart List Page - Server Load
 *
 * Admins edit every list; an owner edits the settings of a list assigned to
 * them (their listening list, or anything an admin handed over). Source,
 * filters and media type stay admin-managed in the editor.
 */

import type { PageServerLoad } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { db } from '#lib/server/db/index.js';
import { rootFolders, scoringProfiles } from '#lib/server/db/schema.js';
import { listSmartListOwners } from '#lib/server/smartlists/owners.js';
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
	const isOwner = Boolean(list.userId) && list.userId === user.id;
	if (!isAdmin && !isOwner) {
		// Do not reveal that someone else's list exists.
		throw error(404, 'Smart list not found');
	}

	const folders = await db.select().from(rootFolders);
	const profiles = await db.select().from(scoringProfiles);
	const users = isAdmin ? await listSmartListOwners() : [];

	return {
		list,
		rootFolders: folders,
		scoringProfiles: profiles,
		users,
		currentUserId: user.id,
		isAdmin
	};
};
