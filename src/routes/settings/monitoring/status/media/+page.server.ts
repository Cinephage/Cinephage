import type { PageServerLoad } from './$types';
import { and, sql, eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	episodeFiles,
	libraries,
	mediaBrowserServers,
	mediaServerSyncedItems,
	movieFiles,
	movies,
	rootFolders,
	series,
	storageInsights
} from '#lib/server/db/schema.js';
import { aggregateMovieRows } from './aggregate-movies.js';
import {
	describeFile,
	hasTechnicalFilter,
	pickDisplayedFile,
	type FileQuality,
	type TechnicalFilters
} from './file-quality.js';
import {
	albumKey,
	audioQualityLabel,
	loadLocalAlbums,
	loadServerAlbums
} from '#lib/server/storage/music-storage.js';
import { getInsightItemResolver } from '#lib/server/storage/insights/items/registry.js';
import type { InsightType } from '#lib/server/storage/insights/types.js';

export type MediaExplorerItem = {
	id: string;
	tmdbId: number;
	title: string;
	year: number | null;
	mediaType: 'movie' | 'tv' | 'music';
	/** Albums only. */
	artistName?: string;
	/** Albums only: "24-bit / 96 kHz" or "320 kbps". */
	audioQuality?: string | null;
	mediaSubType: 'standard' | 'anime';
	libraryId: string | null;
	libraryName: string;
	rootFolderId: string | null;
	rootFolderName: string | null;
	monitored: boolean;
	hasFile: boolean;
	fileSize: number;
	resolution: string | null;
	videoCodec: string | null;
	hdrFormat: string | null;
	audioCodec: string | null;
	containerFormat: string | null;
	addedAt: string | null;
	playCount: number;
	lastPlayedDate: string | null;
	isPlayed: boolean;
	playedPercentage: number | null;
	episodeCount: number | null;
	episodeFileCount: number | null;
	posterPath: string | null;
};

export const load: PageServerLoad = async ({ url, parent }) => {
	await parent();

	const sort = url.searchParams.get('sort') || 'title-asc';
	const typeFilter = url.searchParams.get('type') || 'all';
	const classification = url.searchParams.get('classification') || 'all';
	const libraryFilter = url.searchParams.get('library') || 'all';
	const rootFolderFilter = url.searchParams.get('rootFolder') || 'all';
	const monitoredFilter = url.searchParams.get('monitored') || 'all';
	const fileStatusFilter = url.searchParams.get('fileStatus') || 'all';
	const resolutionFilter = url.searchParams.get('resolution') || 'all';
	const videoCodecFilter = url.searchParams.get('videoCodec') || 'all';
	const hdrFormatFilter = url.searchParams.get('hdrFormat') || 'all';
	const audioCodecFilter = url.searchParams.get('audioCodec') || 'all';
	const containerFilter = url.searchParams.get('container') || 'all';
	const hasPlaysFilter = url.searchParams.get('hasPlays') || 'all';
	const insightId = url.searchParams.get('insightId');

	// A disabled server's synced data is kept (not deleted) so re-enabling and
	// re-syncing is cheap, but its play stats must stop counting here.
	const mediaServers = await db.select().from(mediaBrowserServers);
	const enabledServerIds = mediaServers.filter((s) => s.enabled).map((s) => s.id);

	const [libraryRows, rootFolderRows, movieRows, seriesRows, efRows, playStatsRows] =
		await Promise.all([
			db.select().from(libraries),
			db.select().from(rootFolders),
			db
				.select({
					id: movies.id,
					tmdbId: movies.tmdbId,
					title: movies.title,
					year: movies.year,
					libraryId: movies.libraryId,
					rootFolderId: movies.rootFolderId,
					monitored: movies.monitored,
					hasFile: movies.hasFile,
					added: movies.added,
					posterPath: movies.posterPath,
					fileId: movieFiles.id,
					fileSize: movieFiles.size,
					quality: movieFiles.quality,
					mediaInfo: movieFiles.mediaInfo,
					relativePath: movieFiles.relativePath
				})
				.from(movies)
				.leftJoin(movieFiles, sql`${movieFiles.movieId} = ${movies.id}`),
			db
				.select({
					id: series.id,
					tmdbId: series.tmdbId,
					title: series.title,
					year: series.year,
					libraryId: series.libraryId,
					rootFolderId: series.rootFolderId,
					monitored: series.monitored,
					seriesType: series.seriesType,
					episodeCount: series.episodeCount,
					episodeFileCount: series.episodeFileCount,
					added: series.added,
					posterPath: series.posterPath
				})
				.from(series),
			db
				.select({
					seriesId: episodeFiles.seriesId,
					size: episodeFiles.size,
					quality: episodeFiles.quality,
					mediaInfo: episodeFiles.mediaInfo
				})
				.from(episodeFiles),
			// Movie and TV TMDB ids are separate namespaces (movie 1399 and
			// show 1399 are unrelated), so group by both. Plays are counted on
			// movies and episodes; series/season containers only stand in when
			// a server reported no episode plays, since some servers put an
			// aggregate count on the container as well as on each episode.
			db
				.select({
					tmdbId: mediaServerSyncedItems.tmdbId,
					kind: sql<
						'movie' | 'tv'
					>`CASE WHEN ${mediaServerSyncedItems.itemType} = 'movie' THEN 'movie' ELSE 'tv' END`,
					playCount: sql<number>`CASE
						WHEN COALESCE(SUM(CASE WHEN ${mediaServerSyncedItems.itemType} IN ('movie', 'episode') THEN ${mediaServerSyncedItems.playCount} ELSE 0 END), 0) > 0
							THEN SUM(CASE WHEN ${mediaServerSyncedItems.itemType} IN ('movie', 'episode') THEN ${mediaServerSyncedItems.playCount} ELSE 0 END)
						ELSE COALESCE(MAX(CASE WHEN ${mediaServerSyncedItems.itemType} IN ('series', 'season') THEN ${mediaServerSyncedItems.playCount} ELSE 0 END), 0)
					END`,
					lastPlayedDate: sql<string | null>`MAX(${mediaServerSyncedItems.lastPlayedDate})`,
					isPlayed: sql<number>`MAX(${mediaServerSyncedItems.isPlayed})`,
					playedPercentage: sql<number | null>`MAX(${mediaServerSyncedItems.playedPercentage})`
				})
				.from(mediaServerSyncedItems)
				.where(
					and(
						sql`${mediaServerSyncedItems.tmdbId} IS NOT NULL`,
						sql`${mediaServerSyncedItems.itemType} <> 'track'`,
						inArray(mediaServerSyncedItems.serverId, enabledServerIds)
					)
				)
				.groupBy(
					mediaServerSyncedItems.tmdbId,
					sql`CASE WHEN ${mediaServerSyncedItems.itemType} = 'movie' THEN 'movie' ELSE 'tv' END`
				)
		]);

	const libraryMap = new Map(libraryRows.map((l) => [l.id, l]));
	const rootFolderMap = new Map(rootFolderRows.map((r) => [r.id, r]));

	const technicalFilters: TechnicalFilters = {
		resolution: resolutionFilter,
		videoCodec: videoCodecFilter,
		hdrFormat: hdrFormatFilter,
		audioCodec: audioCodecFilter,
		container: containerFilter
	};
	const technicalFilterActive = hasTechnicalFilter(technicalFilters);

	// Every file's attributes, per title. Technical filters match a title when
	// any one of its files matches all of them together; with none active the
	// title shows its representative file (a movie's best version, a show's
	// first episode file).
	const seriesFileMap = new Map<string, { totalSize: number; files: FileQuality[] }>();
	for (const ef of efRows) {
		let entry = seriesFileMap.get(ef.seriesId);
		if (!entry) {
			entry = { totalSize: 0, files: [] };
			seriesFileMap.set(ef.seriesId, entry);
		}
		entry.totalSize += ef.size ?? 0;
		entry.files.push(describeFile(ef.quality, ef.mediaInfo));
	}

	const movieFilesMap = new Map<string, FileQuality[]>();
	for (const row of movieRows) {
		if (row.fileId === null) continue;
		let files = movieFilesMap.get(row.id);
		if (!files) {
			files = [];
			movieFilesMap.set(row.id, files);
		}
		files.push(describeFile(row.quality, row.mediaInfo));
	}

	const localAlbums = loadLocalAlbums(db);
	const serverAlbums = loadServerAlbums(db);
	const albumQuality = (format: string | null): FileQuality => ({
		resolution: null,
		videoCodec: null,
		hdrFormat: null,
		audioCodec: format,
		containerFormat: null
	});
	const allFiles = [
		...movieFilesMap.values(),
		...[...seriesFileMap.values()].map((e) => e.files),
		...localAlbums.map((album) => album.files.map((file) => albumQuality(file.format)))
	];

	const playStatsKey = (kind: 'movie' | 'tv', tmdbId: number) => `${kind}:${tmdbId}`;
	const playStatsMap = new Map(
		playStatsRows
			.filter((p) => p.tmdbId !== null)
			.map((p) => [playStatsKey(p.kind, p.tmdbId as number), p])
	);

	const EMPTY_QUALITY: FileQuality = {
		resolution: null,
		videoCodec: null,
		hdrFormat: null,
		audioCodec: null,
		containerFormat: null
	};

	// Titles that pass the technical filters. The unfiltered totals are
	// counted separately because those filters are applied while building.
	const allItems: MediaExplorerItem[] = [];
	let allMovieCount = 0;
	let allSeriesCount = 0;
	const libraryIdOptions = new Set<string>();
	const rootFolderIdOptions = new Set<string>();

	for (const movie of aggregateMovieRows(movieRows)) {
		allMovieCount++;
		if (movie.libraryId) libraryIdOptions.add(movie.libraryId);
		if (movie.rootFolderId) rootFolderIdOptions.add(movie.rootFolderId);
		const lib = movie.libraryId ? libraryMap.get(movie.libraryId) : null;
		const rf = movie.rootFolderId ? rootFolderMap.get(movie.rootFolderId) : null;
		const plays = movie.tmdbId ? playStatsMap.get(playStatsKey('movie', movie.tmdbId)) : undefined;
		const best =
			movie.bestQuality || movie.bestMediaInfo
				? describeFile(movie.bestQuality, movie.bestMediaInfo)
				: null;
		// Check the best version first so it is the one shown when it matches.
		const movieFiles = movieFilesMap.get(movie.id) ?? [];
		const shown = pickDisplayedFile(
			best ? [best, ...movieFiles] : movieFiles,
			best,
			technicalFilters
		);
		if (technicalFilterActive && !shown) continue;
		const quality = shown ?? EMPTY_QUALITY;

		allItems.push({
			id: movie.id,
			tmdbId: movie.tmdbId,
			title: movie.title,
			year: movie.year ?? null,
			mediaType: 'movie',
			mediaSubType: lib?.mediaSubType === 'anime' ? 'anime' : 'standard',
			libraryId: movie.libraryId ?? null,
			libraryName: lib?.name ?? '',
			rootFolderId: movie.rootFolderId ?? null,
			rootFolderName: rf?.name ?? null,
			monitored: movie.monitored ?? true,
			hasFile: movie.hasFile ?? false,
			fileSize: movie.totalFileSize,
			...quality,
			addedAt: movie.added ?? null,
			playCount: Number(plays?.playCount ?? 0),
			lastPlayedDate: plays?.lastPlayedDate ?? null,
			isPlayed: Boolean(plays?.isPlayed),
			playedPercentage: plays?.playedPercentage ?? null,
			episodeCount: null,
			episodeFileCount: null,
			posterPath: movie.posterPath ?? null
		});
	}

	for (const row of seriesRows) {
		allSeriesCount++;
		if (row.libraryId) libraryIdOptions.add(row.libraryId);
		if (row.rootFolderId) rootFolderIdOptions.add(row.rootFolderId);
		const lib = row.libraryId ? libraryMap.get(row.libraryId) : null;
		const rf = row.rootFolderId ? rootFolderMap.get(row.rootFolderId) : null;
		const plays = row.tmdbId ? playStatsMap.get(playStatsKey('tv', row.tmdbId)) : undefined;
		const fileStats = seriesFileMap.get(row.id);
		const seriesFiles = fileStats?.files ?? [];
		const shown = pickDisplayedFile(seriesFiles, seriesFiles[0] ?? null, technicalFilters);
		if (technicalFilterActive && !shown) continue;
		const quality = shown ?? EMPTY_QUALITY;

		let isAnime = row.seriesType === 'anime';
		if (!isAnime && lib?.mediaSubType === 'anime') {
			isAnime = true;
		}

		const efc = row.episodeFileCount ?? 0;

		allItems.push({
			id: row.id,
			tmdbId: row.tmdbId,
			title: row.title,
			year: row.year ?? null,
			mediaType: 'tv',
			mediaSubType: isAnime ? 'anime' : 'standard',
			libraryId: row.libraryId ?? null,
			libraryName: lib?.name ?? '',
			rootFolderId: row.rootFolderId ?? null,
			rootFolderName: rf?.name ?? null,
			monitored: row.monitored ?? true,
			hasFile: efc > 0,
			fileSize: fileStats?.totalSize ?? 0,
			...quality,
			addedAt: row.added ?? null,
			playCount: Number(plays?.playCount ?? 0),
			lastPlayedDate: plays?.lastPlayedDate ?? null,
			isPlayed: Boolean(plays?.isPlayed),
			playedPercentage: plays?.playedPercentage ?? null,
			episodeCount: row.episodeCount ?? null,
			episodeFileCount: row.episodeFileCount ?? null,
			posterPath: row.posterPath ?? null
		});
	}

	for (const album of localAlbums) {
		if (album.libraryId) libraryIdOptions.add(album.libraryId);
		if (album.rootFolderId) rootFolderIdOptions.add(album.rootFolderId);
		const shown = pickDisplayedFile(
			album.files.map((file) => albumQuality(file.format)),
			album.files[0] ? albumQuality(album.files[0].format) : null,
			technicalFilters
		);
		if (technicalFilterActive && !shown) continue;
		const file = album.files.find((f) => f.format === shown?.audioCodec);
		const plays = serverAlbums.get(albumKey(album.artistName, album.title));
		const tracksWithFiles = new Set(album.files.map((f) => f.trackId ?? f.id)).size;

		allItems.push({
			id: album.id,
			tmdbId: 0,
			title: album.title,
			artistName: album.artistName,
			year: album.year,
			mediaType: 'music',
			mediaSubType: 'standard',
			libraryId: album.libraryId,
			libraryName: (album.libraryId && libraryMap.get(album.libraryId)?.name) || '',
			rootFolderId: album.rootFolderId,
			rootFolderName: (album.rootFolderId && rootFolderMap.get(album.rootFolderId)?.name) || null,
			monitored: album.monitored,
			hasFile: album.files.length > 0,
			fileSize: album.files.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0),
			...(shown ?? EMPTY_QUALITY),
			audioQuality: file ? audioQualityLabel(file) : null,
			addedAt: album.added,
			playCount: plays?.playCount ?? 0,
			lastPlayedDate: plays?.lastPlayedDate ?? null,
			isPlayed: plays?.isPlayed ?? false,
			playedPercentage: null,
			episodeCount: album.trackTotal || null,
			episodeFileCount: album.trackTotal ? Math.min(tracksWithFiles, album.trackTotal) : null,
			posterPath: null
		});
	}

	// Options come from every file, not only each title's representative one,
	// so a quality that exists only on a later episode or a second movie
	// version can still be selected.
	const uniqueValues = (field: keyof FileQuality): string[] => {
		const set = new Set<string>();
		for (const files of allFiles) {
			for (const file of files) {
				const val = file[field];
				if (val) set.add(val);
			}
		}
		return [...set].sort();
	};

	const filterOptions = {
		resolutions: uniqueValues('resolution'),
		videoCodecs: uniqueValues('videoCodec'),
		hdrFormats: uniqueValues('hdrFormat'),
		audioCodecs: uniqueValues('audioCodec'),
		containers: uniqueValues('containerFormat'),
		libraryIds: [...libraryIdOptions],
		rootFolderIds: [...rootFolderIdOptions]
	};

	let filtered = allItems;

	if (typeFilter !== 'all') {
		filtered = filtered.filter((i) => i.mediaType === typeFilter);
	}

	if (classification !== 'all') {
		const sub = classification === 'anime' ? 'anime' : 'standard';
		filtered = filtered.filter((i) => i.mediaSubType === sub);
	}

	if (libraryFilter !== 'all') {
		filtered = filtered.filter((i) => i.libraryId === libraryFilter);
	}

	if (rootFolderFilter !== 'all') {
		filtered = filtered.filter((i) => i.rootFolderId === rootFolderFilter);
	}

	if (monitoredFilter === 'monitored') {
		filtered = filtered.filter((i) => i.monitored);
	} else if (monitoredFilter === 'unmonitored') {
		filtered = filtered.filter((i) => !i.monitored);
	}

	if (fileStatusFilter === 'hasFile') {
		filtered = filtered.filter((i) => i.hasFile);
	} else if (fileStatusFilter === 'missingFile') {
		filtered = filtered.filter((i) => !i.hasFile);
	}

	// Technical filters (resolution, codecs, HDR, container) were applied per
	// file while building allItems above.

	if (hasPlaysFilter === 'played') {
		filtered = filtered.filter((i) => i.playCount > 0);
	} else if (hasPlaysFilter === 'neverPlayed') {
		filtered = filtered.filter((i) => i.playCount === 0);
	}

	// Scope to a single storage insight's items ("View all in X" from the
	// insight modal). Reuses the same per-type resolver the modal itself
	// calls, so the filtered list is exactly what the insight reported.
	let insightContext: { id: string; title: string; rawItemCount: number } | null = null;
	if (insightId) {
		const insight = db
			.select()
			.from(storageInsights)
			.where(eq(storageInsights.id, insightId))
			.get();
		if (insight) {
			const resolver = getInsightItemResolver(insight.insightType as InsightType);
			const { items } = await resolver({ db, insight, page: 1, limit: 500 });
			const insightIds = new Set(
				items
					.map((item) => item.href?.match(/^\/library\/(?:movie|tv|music)\/(.+)$/)?.[1])
					.filter((id): id is string => Boolean(id))
			);
			filtered = filtered.filter((i) => insightIds.has(i.id));
			// Several insight types (e.g. unplayed) group multiple flagged rows
			// (episodes) under one parent show, so the raw itemCount the insight
			// reported can be much larger than the number of distinct
			// shows/movies left after filtering - surfaced on the page so that
			// isn't read as a data bug.
			insightContext = { id: insight.id, title: insight.title, rawItemCount: insight.itemCount };
		}
	}

	const [sortField, sortDir] = sort.split('-') as [string, string];
	const mult = sortDir === 'desc' ? -1 : 1;

	filtered.sort((a, b) => {
		let cmp: number;
		switch (sortField) {
			case 'title':
				cmp = a.title.localeCompare(b.title);
				break;
			case 'size':
				cmp = (a.fileSize || 0) - (b.fileSize || 0);
				break;
			case 'plays':
				cmp = a.playCount - b.playCount;
				break;
			case 'lastPlayed':
				cmp = (a.lastPlayedDate ?? '').localeCompare(b.lastPlayedDate ?? '');
				break;
			case 'added':
				cmp = (a.addedAt ?? '').localeCompare(b.addedAt ?? '');
				break;
			case 'year':
				cmp = (a.year ?? 0) - (b.year ?? 0);
				break;
			default:
				cmp = a.title.localeCompare(b.title);
		}
		return cmp * mult;
	});

	const totalFileSize = filtered.reduce((sum, i) => sum + i.fileSize, 0);
	const movieCount = filtered.filter((i) => i.mediaType === 'movie').length;
	const seriesCount = filtered.filter((i) => i.mediaType === 'tv').length;

	const albumCount = filtered.filter((i) => i.mediaType === 'music').length;

	return {
		items: filtered,
		albumCount,
		allAlbumCount: localAlbums.length,
		totalCount: filtered.length,
		movieCount,
		seriesCount,
		totalFileSize,
		allItemCount: allMovieCount + allSeriesCount + localAlbums.length,
		allMovieCount,
		allSeriesCount,
		insightContext,
		filterOptions,
		filters: {
			sort,
			type: typeFilter,
			classification,
			library: libraryFilter,
			rootFolder: rootFolderFilter,
			monitored: monitoredFilter,
			fileStatus: fileStatusFilter,
			resolution: resolutionFilter,
			videoCodec: videoCodecFilter,
			hdrFormat: hdrFormatFilter,
			audioCodec: audioCodecFilter,
			container: containerFilter,
			hasPlays: hasPlaysFilter
		}
	};
};
