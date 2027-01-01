/**
 * Smart Lists Page - Server Load
 *
 * Every signed-in account sees its own lists; admins see every list, on the hub
 * grouped by owner, or under "Server lists" when no owner is set. Each card
 * carries the first few item images so the hub shows what is inside a list.
 */

import type { PageServerLoad } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { listSmartListOwners } from '#lib/server/smartlists/owners.js';
import { withSmartListArt } from '#lib/server/smartlists/cards.js';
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

	let ownerById = new Map<string, { name: string; role: string }>();
	if (isAdmin) {
		ownerById = new Map(
			(await listSmartListOwners()).map((owner) => [
				owner.id,
				{ name: owner.name, role: owner.role }
			])
		);
	} else {
		ownerById.set(user.id, {
			name: user.username || user.name || user.email || '',
			role: user.role === 'admin' ? 'admin' : 'user'
		});
	}

	const cards = await withSmartListArt(lists);

	return {
		lists: cards.map((list) => ({
			...list,
			ownerName: list.userId ? (ownerById.get(list.userId)?.name ?? null) : null,
			ownerRole: list.userId ? (ownerById.get(list.userId)?.role ?? 'user') : null
		})),
		isAdmin,
		currentUserId: user.id
	};
};
