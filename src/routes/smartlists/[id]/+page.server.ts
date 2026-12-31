/**
 * Smart List Detail Page - Server Load
 *
 * Admins see every list; a viewer only sees a list they own.
 */

import type { PageServerLoad } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import { error } from '@sveltejs/kit';
import { desc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	scoringProfiles,
	smartListRefreshHistory,
	user as userTable
} from '#lib/server/db/schema.js';
import { getBlockedTmdbIdSet } from '#lib/server/library/status.js';
import { buildListeningProfile } from '#lib/server/music/listening-profile.js';

export const load: PageServerLoad = async ({ locals, params, url }) => {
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
	if (!isAdmin && (!list.userId || list.userId !== user.id)) {
		// Do not reveal that someone else's list exists.
		throw error(404, 'Smart list not found');
	}

	// The owner's display name and the last few refreshes, shown on the page
	// so a list explains itself without opening the editor.
	const owner = list.userId
		? (
				await db
					.select({
						username: userTable.username,
						name: userTable.name,
						email: userTable.email
					})
					.from(userTable)
					.where(eq(userTable.id, list.userId))
					.limit(1)
			)[0]
		: null;
	const ownerName = owner ? owner.username || owner.name || owner.email : null;

	const history = await db
		.select({
			id: smartListRefreshHistory.id,
			refreshType: smartListRefreshHistory.refreshType,
			status: smartListRefreshHistory.status,
			itemsFound: smartListRefreshHistory.itemsFound,
			itemsNew: smartListRefreshHistory.itemsNew,
			itemsRemoved: smartListRefreshHistory.itemsRemoved,
			itemsAutoAdded: smartListRefreshHistory.itemsAutoAdded,
			albumsAutoAdded: smartListRefreshHistory.albumsAutoAdded,
			tracksAutoAdded: smartListRefreshHistory.tracksAutoAdded,
			durationMs: smartListRefreshHistory.durationMs,
			startedAt: smartListRefreshHistory.startedAt
		})
		.from(smartListRefreshHistory)
		.where(eq(smartListRefreshHistory.smartListId, params.id))
		.orderBy(desc(smartListRefreshHistory.startedAt))
		.limit(5);

	let scoringProfileName: string | null = null;
	if (list.scoringProfileId) {
		const profile = (
			await db
				.select({ name: scoringProfiles.name })
				.from(scoringProfiles)
				.where(eq(scoringProfiles.id, list.scoringProfileId))
				.limit(1)
		)[0];
		scoringProfileName = profile?.name ?? null;
	}

	const page = parseInt(url.searchParams.get('page') ?? '1');
	const inLibrary = url.searchParams.get('inLibrary');
	const includeExcluded = url.searchParams.get('includeExcluded') === 'true';
	const query = url.searchParams.get('q') ?? '';
	const GRID_PAGE_SIZE = 36; // LCM of 9 (desktop cols) and 4 (mobile cols) for full rows on both

	const items = await service.getSmartListItems(params.id, {
		page,
		limit: GRID_PAGE_SIZE,
		inLibrary: inLibrary === 'true' ? true : inLibrary === 'false' ? false : null,
		includeExcluded,
		query,
		activeOnly: list.mediaType === 'music'
	});

	const blockedIds = await getBlockedTmdbIdSet('all');
	const filteredItems =
		blockedIds.size > 0
			? items.items.filter((item) => item.tmdbId == null || !blockedIds.has(item.tmdbId))
			: items.items;

	let listeningSummary: {
		creditedSessions: number;
		coldStart: boolean;
		topArtists: string[];
		topGenres: string[];
	} | null = null;
	if (list.mediaType === 'music' && list.listSourceType === 'user-listening' && list.userId) {
		const profile = buildListeningProfile(list.userId);
		listeningSummary = {
			creditedSessions: profile.creditedSessions,
			coldStart: profile.coldStart,
			topArtists: profile.artists.slice(0, 3).map((artist) => artist.name),
			topGenres: profile.genres.slice(0, 3).map((genre) => genre.name)
		};
	}

	return {
		list,
		items: filteredItems,
		filters: {
			inLibrary: inLibrary === 'true' ? 'in' : inLibrary === 'false' ? 'out' : 'all',
			showExcluded: includeExcluded,
			query
		},
		pagination: {
			page: items.page,
			totalPages: items.totalPages,
			totalItems: items.totalItems
		},
		isAdmin,
		listeningSummary,
		ownerName,
		history,
		scoringProfileName
	};
};
