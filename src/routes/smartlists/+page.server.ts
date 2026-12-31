/**
 * Smart Lists Page - Server Load
 *
 * Every signed-in account sees its own lists; admins see every list and who
 * each one is for. A personal music list (source `user-listening`) is created
 * on the first visit so "Your list" lives in Smart Lists.
 */

import type { PageServerLoad } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { listSmartListOwners } from '#lib/server/smartlists/owners.js';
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

	let ownerNames = new Map<string, string>();
	if (isAdmin) {
		ownerNames = new Map((await listSmartListOwners()).map((owner) => [owner.id, owner.name]));
	}

	return {
		lists: lists.map((list) => ({
			...list,
			ownerName: list.userId ? (ownerNames.get(list.userId) ?? null) : null
		})),
		isAdmin
	};
};
