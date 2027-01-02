/**
 * Owner page: every Smart List that belongs to one user, so an admin can see
 * all of them in one place and change any of them. Admin only.
 */
import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { requireAdminPage } from '#lib/server/auth/authorization.js';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { withSmartListArt } from '#lib/server/smartlists/cards.js';

export const load: PageServerLoad = async ({ locals, params }) => {
	requireAdminPage(locals);

	const [profile] = await db
		.select({
			id: user.id,
			username: user.username,
			name: user.name,
			email: user.email,
			role: user.role
		})
		.from(user)
		.where(eq(user.id, params.id))
		.limit(1);

	if (!profile) {
		throw error(404, 'User not found');
	}

	const lists = await getSmartListService().getAllSmartListsForUser(profile.id);
	const cards = await withSmartListArt(lists);

	return {
		owner: {
			id: profile.id,
			name: profile.username || profile.name || profile.email,
			role: profile.role === 'admin' ? 'admin' : 'user'
		},
		lists: cards
	};
};
