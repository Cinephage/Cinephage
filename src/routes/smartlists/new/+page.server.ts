/**
 * Create Smart List Page - Server Load
 */

import type { PageServerLoad } from './$types';
import { requireAdminPage } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { rootFolders, scoringProfiles } from '#lib/server/db/schema.js';
import { listSmartListOwners } from '#lib/server/smartlists/owners.js';

export const load: PageServerLoad = async ({ locals, url }) => {
	requireAdminPage(locals);
	const folders = await db.select().from(rootFolders);
	const profiles = await db.select().from(scoringProfiles);
	const owners = await listSmartListOwners();
	// "New list for <owner>" links land here with ?owner=<id>; use it when it names a real account.
	const requestedOwner = url.searchParams.get('owner');
	const defaultOwnerId = owners.some((owner) => owner.id === requestedOwner)
		? (requestedOwner as string)
		: '';

	return {
		rootFolders: folders,
		scoringProfiles: profiles,
		users: owners,
		currentUserId: locals.user?.id ?? '',
		defaultOwnerId
	};
};
