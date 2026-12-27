import type { LibraryBreakdownItem } from '#lib/components/storage/utils.js';
import type { KindId } from '#lib/media-kinds/registry.js';
import { sql } from 'drizzle-orm';
import { getRootFolderService } from '#lib/server/downloadClients/RootFolderService.js';
import { getEffectiveAnimeRootFolderEnforcement } from '#lib/server/library/anime-root-enforcement-settings.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import {
	filesystemKey,
	resolveFilesystemId,
	summarizeFilesystemCapacity
} from '#lib/server/storage/filesystem-capacity.js';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	episodeFiles,
	episodes,
	libraryScanHistory,
	movieFiles,
	movies,
	series,
	subtitles,
	trackFiles,
	unmatchedFiles
} from '#lib/server/db/schema.js';

type StorageBreakdownItem = {
	id: string;
	name: string;
	mediaType: KindId;
	mediaSubType: 'standard' | 'anime';
	usedBytes: number;
	itemCount: number;
	path?: string | null;
	hasRootFolder?: boolean;
	accessible?: boolean;
	readOnly?: boolean;
	freeSpaceBytes?: number | null;
	totalSpaceBytes?: number | null;
	freeSpaceFormatted?: string | null;
	rootFolderCount?: number;
	rootFolderIds?: string[];
	detachedItemCount?: number;
	defaultSearchOnAdd?: boolean;
	defaultWantsSubtitles?: boolean;
	defaultEpisodeOrdering?: 'tmdb' | 'tvmaze' | 'tvdb' | 'imdb';
	unmatchedCount?: number;
	lastScannedAt?: string | null;
	lastScanStatus?: string | null;
	needsScan?: boolean;
	freeRatio?: number | null;
	filesystemId?: string | null;
};

export async function loadStorageLayoutData() {
	const rootFolderService = getRootFolderService();
	const libraryService = getLibraryEntityService();

	const [
		rootFolders,
		enforceAnimeSubtype,
		fileManagementSettings,
		libraries,
		movieStats,
		tvStats,
		subtitleStats,
		musicStats,
		libraryMovieUsage,
		librarySeriesUsage,
		libraryMusicUsage,
		detachedMovieUsage,
		detachedSeriesUsage,
		detachedAlbumUsage,
		rootFolderMovieUsage,
		rootFolderSeriesUsage,
		rootFolderAlbumUsage,
		rootFolderMovieSubtitleUsage,
		rootFolderEpisodeSubtitleUsage,
		unmatchedStats,
		unmatchedByRootFolder,
		recentRootFolderScans,
		lastScan
	] = await Promise.all([
		rootFolderService.getFolders(),
		getEffectiveAnimeRootFolderEnforcement(),
		getFileManagementSettings(),
		libraryService.listLibraries(),
		db
			.select({
				usedBytes: sql<number>`COALESCE(SUM(${movieFiles.size}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${movies.id})`
			})
			.from(movies)
			.leftJoin(movieFiles, sql`${movieFiles.movieId} = ${movies.id}`)
			.get(),
		db
			.select({
				usedBytes: sql<number>`COALESCE(SUM(${episodeFiles.size}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${series.id})`
			})
			.from(series)
			.leftJoin(episodeFiles, sql`${episodeFiles.seriesId} = ${series.id}`)
			.get(),
		db
			.select({
				usedBytes: sql<number>`COALESCE(SUM(${subtitles.size}), 0)`,
				itemCount: sql<number>`COUNT(${subtitles.id})`
			})
			.from(subtitles)
			.get(),
		db
			.select({
				usedBytes: sql<number>`COALESCE(SUM(${trackFiles.sizeBytes}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${albums.id})`
			})
			.from(albums)
			.leftJoin(trackFiles, sql`${trackFiles.albumId} = ${albums.id}`)
			.get(),
		db
			.select({
				libraryId: movies.libraryId,
				usedBytes: sql<number>`COALESCE(SUM(${movieFiles.size}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${movies.id})`
			})
			.from(movies)
			.leftJoin(movieFiles, sql`${movieFiles.movieId} = ${movies.id}`)
			.groupBy(movies.libraryId),
		db
			.select({
				libraryId: series.libraryId,
				usedBytes: sql<number>`COALESCE(SUM(${episodeFiles.size}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${series.id})`
			})
			.from(series)
			.leftJoin(episodeFiles, sql`${episodeFiles.seriesId} = ${series.id}`)
			.groupBy(series.libraryId),
		db
			.select({
				libraryId: albums.libraryId,
				usedBytes: sql<number>`COALESCE(SUM(${trackFiles.sizeBytes}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${albums.id})`
			})
			.from(albums)
			.leftJoin(trackFiles, sql`${trackFiles.albumId} = ${albums.id}`)
			.groupBy(albums.libraryId),
		db
			.select({
				libraryId: movies.libraryId,
				itemCount: sql<number>`COUNT(DISTINCT ${movies.id})`
			})
			.from(movies)
			.where(sql`${movies.rootFolderId} IS NULL`)
			.groupBy(movies.libraryId),
		db
			.select({
				libraryId: series.libraryId,
				itemCount: sql<number>`COUNT(DISTINCT ${series.id})`
			})
			.from(series)
			.where(sql`${series.rootFolderId} IS NULL`)
			.groupBy(series.libraryId),
		db
			.select({
				libraryId: albums.libraryId,
				itemCount: sql<number>`COUNT(DISTINCT ${albums.id})`
			})
			.from(albums)
			.where(sql`${albums.rootFolderId} IS NULL`)
			.groupBy(albums.libraryId),
		// Per-root-folder usage comes from each item's own root folder, not
		// from its library's default folder: a library can span several
		// folders, and attributing by default folder lumps all of them into one.
		db
			.select({
				rootFolderId: movies.rootFolderId,
				usedBytes: sql<number>`COALESCE(SUM(${movieFiles.size}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${movies.id})`
			})
			.from(movies)
			.leftJoin(movieFiles, sql`${movieFiles.movieId} = ${movies.id}`)
			.where(sql`${movies.rootFolderId} IS NOT NULL`)
			.groupBy(movies.rootFolderId),
		db
			.select({
				rootFolderId: series.rootFolderId,
				usedBytes: sql<number>`COALESCE(SUM(${episodeFiles.size}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${series.id})`
			})
			.from(series)
			.leftJoin(episodeFiles, sql`${episodeFiles.seriesId} = ${series.id}`)
			.where(sql`${series.rootFolderId} IS NOT NULL`)
			.groupBy(series.rootFolderId),
		db
			.select({
				rootFolderId: albums.rootFolderId,
				usedBytes: sql<number>`COALESCE(SUM(${trackFiles.sizeBytes}), 0)`,
				itemCount: sql<number>`COUNT(DISTINCT ${albums.id})`
			})
			.from(albums)
			.leftJoin(trackFiles, sql`${trackFiles.albumId} = ${albums.id}`)
			.where(sql`${albums.rootFolderId} IS NOT NULL`)
			.groupBy(albums.rootFolderId),
		// Subtitles take space in the same folders, but are not items of their
		// own: they add to the size and leave the count alone.
		db
			.select({
				rootFolderId: movies.rootFolderId,
				usedBytes: sql<number>`COALESCE(SUM(${subtitles.size}), 0)`,
				itemCount: sql<number>`0`
			})
			.from(subtitles)
			.innerJoin(movies, sql`${movies.id} = ${subtitles.movieId}`)
			.where(sql`${movies.rootFolderId} IS NOT NULL`)
			.groupBy(movies.rootFolderId),
		db
			.select({
				rootFolderId: series.rootFolderId,
				usedBytes: sql<number>`COALESCE(SUM(${subtitles.size}), 0)`,
				itemCount: sql<number>`0`
			})
			.from(subtitles)
			.innerJoin(episodes, sql`${episodes.id} = ${subtitles.episodeId}`)
			.innerJoin(series, sql`${series.id} = ${episodes.seriesId}`)
			.where(sql`${series.rootFolderId} IS NOT NULL`)
			.groupBy(series.rootFolderId),
		db
			.select({
				itemCount: sql<number>`COUNT(${unmatchedFiles.id})`
			})
			.from(unmatchedFiles)
			.get(),
		db
			.select({
				rootFolderId: unmatchedFiles.rootFolderId,
				itemCount: sql<number>`COUNT(${unmatchedFiles.id})`
			})
			.from(unmatchedFiles)
			.groupBy(unmatchedFiles.rootFolderId),
		db
			.select({
				rootFolderId: libraryScanHistory.rootFolderId,
				status: libraryScanHistory.status,
				startedAt: libraryScanHistory.startedAt,
				completedAt: libraryScanHistory.completedAt
			})
			.from(libraryScanHistory)
			.where(
				sql`${libraryScanHistory.rootFolderId} IS NOT NULL AND ${libraryScanHistory.startedAt} = (
					SELECT MAX(started_at) FROM library_scan_history h2
					WHERE h2.root_folder_id = ${libraryScanHistory.rootFolderId}
				)`
			),
		db
			.select({
				status: libraryScanHistory.status,
				scanType: libraryScanHistory.scanType,
				startedAt: libraryScanHistory.startedAt,
				completedAt: libraryScanHistory.completedAt,
				filesScanned: libraryScanHistory.filesScanned,
				filesAdded: libraryScanHistory.filesAdded,
				filesUpdated: libraryScanHistory.filesUpdated,
				filesRemoved: libraryScanHistory.filesRemoved,
				unmatchedFiles: libraryScanHistory.unmatchedFiles,
				errorMessage: libraryScanHistory.errorMessage
			})
			.from(libraryScanHistory)
			.orderBy(sql`${libraryScanHistory.startedAt} DESC`)
			.limit(1)
			.get()
	]);

	const usageByLibrary = new Map<string, { usedBytes: number; itemCount: number }>();
	const detachedByLibrary = new Map<string, number>();
	const unmatchedByRootFolderMap = new Map<string, number>();
	const latestScanByRootFolder = new Map<
		string,
		{ status: string | null; startedAt: string | null; completedAt: string | null }
	>();

	for (const row of [...libraryMovieUsage, ...librarySeriesUsage, ...libraryMusicUsage]) {
		if (!row.libraryId) continue;
		const current = usageByLibrary.get(row.libraryId) ?? { usedBytes: 0, itemCount: 0 };
		current.usedBytes += Number(row.usedBytes ?? 0);
		current.itemCount += Number(row.itemCount ?? 0);
		usageByLibrary.set(row.libraryId, current);
	}

	for (const row of [...detachedMovieUsage, ...detachedSeriesUsage, ...detachedAlbumUsage]) {
		if (!row.libraryId) continue;
		detachedByLibrary.set(
			row.libraryId,
			(detachedByLibrary.get(row.libraryId) ?? 0) + Number(row.itemCount ?? 0)
		);
	}

	const usageByRootFolder = new Map<string, { usedBytes: number; itemCount: number }>();
	for (const row of [
		...rootFolderMovieUsage,
		...rootFolderSeriesUsage,
		...rootFolderAlbumUsage,
		...rootFolderMovieSubtitleUsage,
		...rootFolderEpisodeSubtitleUsage
	]) {
		if (!row.rootFolderId) continue;
		const current = usageByRootFolder.get(row.rootFolderId) ?? { usedBytes: 0, itemCount: 0 };
		current.usedBytes += Number(row.usedBytes ?? 0);
		current.itemCount += Number(row.itemCount ?? 0);
		usageByRootFolder.set(row.rootFolderId, current);
	}

	for (const row of unmatchedByRootFolder) {
		if (!row.rootFolderId) continue;
		unmatchedByRootFolderMap.set(row.rootFolderId, Number(row.itemCount ?? 0));
	}

	for (const row of recentRootFolderScans) {
		if (!row.rootFolderId || latestScanByRootFolder.has(row.rootFolderId)) continue;
		latestScanByRootFolder.set(row.rootFolderId, {
			status: row.status,
			startedAt: row.startedAt,
			completedAt: row.completedAt
		});
	}

	const libraryBreakdown: LibraryBreakdownItem[] = libraries.map((library) => {
		const usage = usageByLibrary.get(library.id) ?? { usedBytes: 0, itemCount: 0 };
		const unmatchedCount = (library.rootFolders ?? []).reduce(
			(sum, folder) => sum + (unmatchedByRootFolderMap.get(folder.id) ?? 0),
			0
		);
		const needsScan =
			(library.rootFolders?.length ?? 0) > 0 &&
			library.rootFolders.some((folder) => {
				const scan = latestScanByRootFolder.get(folder.id);
				return !scan || scan.status !== 'completed';
			});
		return {
			id: library.id,
			name: library.name,
			slug: library.slug,
			isDefault: library.isDefault,
			mediaType: library.mediaType,
			mediaSubType: library.mediaSubType,
			usedBytes: usage.usedBytes,
			itemCount: usage.itemCount,
			path: library.defaultRootFolderPath,
			hasRootFolder: (library.rootFolders?.length ?? 0) > 0,
			rootFolderCount: library.rootFolders?.length ?? 0,
			rootFolderIds: library.rootFolders?.map((f) => f.id) ?? [],
			detachedItemCount: detachedByLibrary.get(library.id) ?? 0,
			defaultSearchOnAdd: library.defaultSearchOnAdd,
			defaultWantsSubtitles: library.defaultWantsSubtitles,
			defaultEpisodeOrdering: library.defaultEpisodeOrdering,
			unmatchedCount,
			needsScan,
			scanMode: library.scanMode
		};
	});

	const deviceIds = await Promise.all(
		rootFolders.map((folder) =>
			folder.totalSpaceBytes ? resolveFilesystemId(folder.path) : Promise.resolve(null)
		)
	);

	const rootFolderBreakdown: StorageBreakdownItem[] = rootFolders.map((folder, index) => {
		const { usedBytes, itemCount } = usageByRootFolder.get(folder.id) ?? {
			usedBytes: 0,
			itemCount: 0
		};
		return {
			id: folder.id,
			name: folder.name,
			path: folder.path,
			mediaType: folder.mediaType,
			mediaSubType: folder.mediaSubType ?? 'standard',
			usedBytes,
			itemCount,
			accessible: folder.accessible,
			readOnly: folder.readOnly,
			freeSpaceBytes: folder.freeSpaceBytes,
			totalSpaceBytes: folder.totalSpaceBytes ?? null,
			freeSpaceFormatted: folder.freeSpaceFormatted ?? null,
			freeRatio:
				folder.totalSpaceBytes !== null &&
				folder.totalSpaceBytes !== undefined &&
				folder.totalSpaceBytes > 0
					? Number(folder.freeSpaceBytes ?? 0) / Number(folder.totalSpaceBytes)
					: null,
			filesystemId: filesystemKey(folder, deviceIds[index]),
			unmatchedCount: unmatchedByRootFolderMap.get(folder.id) ?? 0,
			lastScannedAt: latestScanByRootFolder.get(folder.id)?.completedAt ?? null,
			lastScanStatus: latestScanByRootFolder.get(folder.id)?.status ?? null,
			needsScan:
				!latestScanByRootFolder.has(folder.id) ||
				latestScanByRootFolder.get(folder.id)?.status !== 'completed'
		};
	});

	const librariesWithoutRootFolder = libraryBreakdown.filter((item) => !item.hasRootFolder).length;
	const inaccessibleRootFolders = rootFolderBreakdown.filter(
		(item) => item.accessible === false
	).length;
	const readOnlyRootFolders = rootFolderBreakdown.filter((item) => item.readOnly === true).length;

	return {
		rootFolders,
		enforceAnimeSubtype,
		symlinkModeEnabled: fileManagementSettings.importMode === 'symlink',
		libraries,
		storage: {
			totalUsedBytes:
				Number(movieStats?.usedBytes ?? 0) +
				Number(tvStats?.usedBytes ?? 0) +
				Number(subtitleStats?.usedBytes ?? 0) +
				Number(musicStats?.usedBytes ?? 0),
			moviesUsedBytes: Number(movieStats?.usedBytes ?? 0),
			tvUsedBytes: Number(tvStats?.usedBytes ?? 0),
			subtitlesUsedBytes: Number(subtitleStats?.usedBytes ?? 0),
			musicUsedBytes: Number(musicStats?.usedBytes ?? 0),
			albumCount: Number(musicStats?.itemCount ?? 0),
			movieCount: Number(movieStats?.itemCount ?? 0),
			seriesCount: Number(tvStats?.itemCount ?? 0),
			subtitleCount: Number(subtitleStats?.itemCount ?? 0),
			libraryBreakdown,
			rootFolderBreakdown,
			capacity: summarizeFilesystemCapacity(
				rootFolderBreakdown.map((item) => ({
					id: item.id,
					path: item.path ?? '',
					totalSpaceBytes: item.totalSpaceBytes,
					freeSpaceBytes: item.freeSpaceBytes,
					filesystemId: item.filesystemId ?? null
				}))
			),
			health: {
				librariesWithoutRootFolder,
				inaccessibleRootFolders,
				readOnlyRootFolders,
				unmatchedFiles: Number(unmatchedStats?.itemCount ?? 0),
				rootFoldersNeedingScan: rootFolderBreakdown.filter((item) => item.needsScan).length,
				totalDetachedItems: [...detachedByLibrary.values()].reduce((sum, count) => sum + count, 0),
				lastScan: lastScan
					? {
							status: lastScan.status,
							scanType: lastScan.scanType,
							startedAt: lastScan.startedAt,
							completedAt: lastScan.completedAt,
							filesScanned: Number(lastScan.filesScanned ?? 0),
							filesAdded: Number(lastScan.filesAdded ?? 0),
							filesUpdated: Number(lastScan.filesUpdated ?? 0),
							filesRemoved: Number(lastScan.filesRemoved ?? 0),
							unmatchedFiles: Number(lastScan.unmatchedFiles ?? 0),
							errorMessage: lastScan.errorMessage,
							durationMs:
								lastScan.startedAt && lastScan.completedAt
									? new Date(lastScan.completedAt).getTime() -
										new Date(lastScan.startedAt).getTime()
									: null
						}
					: null
			}
		}
	};
}
