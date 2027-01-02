/**
 * Smart List Detail Page - Server Load
 *
 * Admins see every list; a viewer only sees a list they own.
 */

import type { PageServerLoad } from './$types';
import { getSmartListService } from '#lib/server/smartlists/index.js';
import type { SmartListItemSort } from '#lib/server/smartlists/types.js';
import { error } from '@sveltejs/kit';
import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	movies,
	scoringProfiles,
	series,
	smartListRefreshHistory,
	user as userTable
} from '#lib/server/db/schema.js';
import { getBlockedTmdbIdSet } from '#lib/server/library/status.js';
import { buildListeningProfile } from '#lib/server/music/listening-profile.js';

const VIDEO_SORTS: SmartListItemSort[] = ['position', 'rating', 'newest', 'title'];
const MUSIC_SORTS: SmartListItemSort[] = ['position', 'newest', 'title'];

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
	const allowedSorts = list.mediaType === 'music' ? MUSIC_SORTS : VIDEO_SORTS;
	const requestedSort = url.searchParams.get('order') as SmartListItemSort | null;
	const order: SmartListItemSort =
		requestedSort && allowedSorts.includes(requestedSort) ? requestedSort : 'position';
	const GRID_PAGE_SIZE = 36; // LCM of 6 (desktop cols) and 2/3 (mobile cols) for full rows
	const activeOnly = list.mediaType === 'music';

	const stats = await service.getSmartListStats(params.id, { activeOnly });

	const items = await service.getSmartListItems(params.id, {
		page,
		limit: GRID_PAGE_SIZE,
		inLibrary: inLibrary === 'true' ? true : inLibrary === 'false' ? false : null,
		includeExcluded,
		query,
		activeOnly,
		sort: order
	});

	const blockedIds = await getBlockedTmdbIdSet('all');
	const filteredItems =
		blockedIds.size > 0
			? items.items.filter((item) => item.tmdbId == null || !blockedIds.has(item.tmdbId))
			: items.items;

	// Whether an in-library row has a file on disk: the movie flag, the series'
	// episode-file count or the album's file flag. Stays false for the rest.
	const movieIds = filteredItems
		.filter((item) => item.mediaType === 'movie' && item.movieId)
		.map((item) => item.movieId as string);
	const seriesIds = filteredItems
		.filter((item) => item.mediaType === 'tv' && item.seriesId)
		.map((item) => item.seriesId as string);
	const albumIds = filteredItems
		.filter((item) => item.mediaType === 'music' && item.albumId)
		.map((item) => item.albumId as string);

	const [movieFiles, seriesFiles, albumFiles] = await Promise.all([
		movieIds.length
			? db
					.select({ id: movies.id, hasFile: movies.hasFile })
					.from(movies)
					.where(inArray(movies.id, movieIds))
			: Promise.resolve([]),
		seriesIds.length
			? db
					.select({ id: series.id, hasFile: series.episodeFileCount })
					.from(series)
					.where(inArray(series.id, seriesIds))
			: Promise.resolve([]),
		albumIds.length
			? db
					.select({ id: albums.id, hasFile: albums.hasFile })
					.from(albums)
					.where(inArray(albums.id, albumIds))
			: Promise.resolve([])
	]);

	const onDiskMovies = new Set(movieFiles.filter((row) => row.hasFile).map((row) => row.id));
	const onDiskSeries = new Set(
		seriesFiles.filter((row) => (row.hasFile ?? 0) > 0).map((row) => row.id)
	);
	const onDiskAlbums = new Set(albumFiles.filter((row) => row.hasFile).map((row) => row.id));
	const itemsWithFiles = filteredItems.map((item) => ({
		...item,
		hasFile:
			item.mediaType === 'movie'
				? Boolean(item.movieId && onDiskMovies.has(item.movieId))
				: item.mediaType === 'tv'
					? Boolean(item.seriesId && onDiskSeries.has(item.seriesId))
					: Boolean(item.albumId && onDiskAlbums.has(item.albumId))
	}));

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
		items: itemsWithFiles,
		filters: {
			inLibrary: inLibrary === 'true' ? 'in' : inLibrary === 'false' ? 'out' : 'all',
			showExcluded: includeExcluded,
			query,
			order
		},
		stats,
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
