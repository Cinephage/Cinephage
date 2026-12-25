import type { LayoutServerLoad } from './$types';
import { db } from '#lib/server/db/index.js';
import {
	mediaServerSyncedItems,
	mediaServerSyncedRuns,
	mediaBrowserServers,
	movies,
	movieFiles,
	series,
	episodeFiles,
	trackFiles,
	tracks,
	albums,
	artists,
	storageInsights
} from '#lib/server/db/schema.js';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import {
	extractResolution,
	extractVideoCodec,
	classifyHdr,
	extractAudioCodec,
	extractContainer,
	heightToResolution
} from '#lib/server/storage/reconciliation/matchers.js';
import { audioQualityLabel } from '#lib/server/storage/music-storage.js';

/** One row of a ranked list (Most Played, Largest Files). */
export type RankedMediaItem = {
	title: string;
	/** Library detail page, when Cinephage tracks the title. */
	href: string | null;
	playCount?: number;
	fileSize?: number | null;
	resolution: string | null;
	videoCodec?: string | null;
};

export const load: LayoutServerLoad = async ({ parent }) => {
	await parent();

	const servers = await db.select().from(mediaBrowserServers);
	// A disabled server's synced data is kept (not deleted) so re-enabling and
	// re-syncing is cheap, but it must stop counting toward every aggregate
	// stat below - including the per-server serverStatuses list, which is
	// fully hidden (not just its data) once a server is disabled.
	const enabledServerIds = servers.filter((s) => s.enabled).map((s) => s.id);
	const serverFilter = inArray(mediaServerSyncedItems.serverId, enabledServerIds);
	// Track rows feed the music card; they must not leak into the video
	// play totals or quality breakdowns on this page.
	const enabledFilter = and(serverFilter, sql`${mediaServerSyncedItems.itemType} <> 'track'`);
	const musicEnabled = and(serverFilter, sql`${mediaServerSyncedItems.itemType} = 'track'`);
	// Play totals and rankings count playable leaves only. Some servers report
	// aggregate play counts on series/season containers too, so including them
	// alongside their episodes double-counts every episode play.
	const playableFilter = and(
		serverFilter,
		inArray(mediaServerSyncedItems.itemType, ['movie', 'episode'])
	);

	const playsResult =
		enabledServerIds.length === 0
			? [{ total: 0 }]
			: await db
					.select({ total: sql<number>`coalesce(sum(${mediaServerSyncedItems.playCount}), 0)` })
					.from(mediaServerSyncedItems)
					.where(playableFilter);
	const totalPlays = playsResult[0]?.total ?? 0;

	const [musicPlayRows, musicTrackRows, musicArtistRows, musicAlbumRows, musicFormatRows] =
		enabledServerIds.length === 0
			? [[{ total: 0 }], [{ count: 0 }], [], [], []]
			: await Promise.all([
					db
						.select({ total: sql<number>`coalesce(sum(${mediaServerSyncedItems.playCount}), 0)` })
						.from(mediaServerSyncedItems)
						.where(musicEnabled),
					db
						.select({ count: sql<number>`count(*)` })
						.from(mediaServerSyncedItems)
						.where(musicEnabled),
					db
						.select({
							artist: mediaServerSyncedItems.artistName,
							plays: sql<number>`coalesce(sum(${mediaServerSyncedItems.playCount}), 0)`
						})
						.from(mediaServerSyncedItems)
						.where(and(musicEnabled, isNotNull(mediaServerSyncedItems.artistName)))
						.groupBy(mediaServerSyncedItems.artistName)
						.orderBy(sql`sum(${mediaServerSyncedItems.playCount}) desc`)
						.limit(5),
					db
						.select({
							artist: mediaServerSyncedItems.artistName,
							album: mediaServerSyncedItems.albumName,
							plays: sql<number>`coalesce(sum(${mediaServerSyncedItems.playCount}), 0)`,
							tracks: sql<number>`count(*)`
						})
						.from(mediaServerSyncedItems)
						.where(and(musicEnabled, isNotNull(mediaServerSyncedItems.albumName)))
						.groupBy(mediaServerSyncedItems.artistName, mediaServerSyncedItems.albumName)
						.orderBy(sql`sum(${mediaServerSyncedItems.playCount}) desc`)
						.limit(5),
					db
						.select({
							label: mediaServerSyncedItems.audioCodec,
							count: sql<number>`count(*)`
						})
						.from(mediaServerSyncedItems)
						.where(musicEnabled)
						.groupBy(mediaServerSyncedItems.audioCodec)
						.orderBy(sql`count(*) desc`)
				]);

	const music = {
		plays: musicPlayRows[0]?.total ?? 0,
		tracks: musicTrackRows[0]?.count ?? 0,
		topArtists: musicArtistRows.map((row: { artist: string | null; plays: number }) => ({
			name: row.artist ?? 'Unknown',
			plays: row.plays
		})),
		topAlbums: musicAlbumRows.map(
			(row: { artist: string | null; album: string | null; plays: number; tracks: number }) => ({
				artist: row.artist,
				album: row.album ?? 'Unknown',
				plays: row.plays,
				tracks: row.tracks
			})
		),
		formatBreakdown: musicFormatRows.map((row: { label: string | null; count: number }) => ({
			label: row.label ?? 'Unknown',
			count: row.count
		}))
	};

	// Quality data (resolution/codec/HDR/audio/container, and which items
	// have it at all) is Cinephage's own - extracted via ffprobe at import
	// time - and has nothing to do with whether a media server is connected,
	// enabled, or synced. Unlike play counts (only a media server can report
	// those), source these from local movie/episode files instead of
	// mediaServerSyncedItems, reusing the same extraction helpers the Media
	// Explorer page uses so labels stay consistent everywhere.
	const localMovieFiles = db
		.select({
			movieId: movieFiles.movieId,
			quality: movieFiles.quality,
			mediaInfo: movieFiles.mediaInfo
		})
		.from(movieFiles)
		.all();
	const localEpisodeFiles = db
		.select({
			seriesId: episodeFiles.seriesId,
			quality: episodeFiles.quality,
			mediaInfo: episodeFiles.mediaInfo
		})
		.from(episodeFiles)
		.all();
	const localTrackFiles = db
		.select({ albumId: trackFiles.albumId, format: trackFiles.format })
		.from(trackFiles)
		.all();
	const localFiles: Array<{ quality: unknown; mediaInfo: unknown }> = [
		...localMovieFiles.map((f) => ({ quality: f.quality, mediaInfo: f.mediaInfo })),
		...localEpisodeFiles.map((f) => ({ quality: f.quality, mediaInfo: f.mediaInfo }))
	];

	const uniqueItems =
		new Set(localMovieFiles.map((f) => f.movieId)).size +
		new Set(localEpisodeFiles.map((f) => f.seriesId)).size +
		new Set(localTrackFiles.map((f) => f.albumId)).size;

	function tallyLocalFiles(
		extractLabel: (
			quality: Parameters<typeof extractResolution>[0],
			mediaInfo: Parameters<typeof extractResolution>[1]
		) => string | null
	): Array<{ label: string; count: number }> {
		const counts = new Map<string, number>();
		for (const f of localFiles) {
			const label = extractLabel(
				f.quality as Parameters<typeof extractResolution>[0],
				f.mediaInfo as Parameters<typeof extractResolution>[1]
			);
			if (!label) continue;
			counts.set(label, (counts.get(label) ?? 0) + 1);
		}
		return [...counts.entries()]
			.map(([label, count]) => ({ label, count }))
			.sort((a, b) => b.count - a.count);
	}

	const resolutionBreakdown = tallyLocalFiles((q, m) => extractResolution(q, m));
	const codecBreakdown = tallyLocalFiles((q, m) => extractVideoCodec(q, m));
	// Probed files without HDR count as SDR; files with no probe data are
	// left out rather than guessed SDR. Same classification as the Media
	// Explorer HDR filter, so a chart segment and its filter agree.
	const hdrBreakdown = tallyLocalFiles((q, m) => classifyHdr(q, m));
	// Tracks join the audio chart only: the others describe video.
	const audioCounts = new Map(
		tallyLocalFiles((_q, m) => extractAudioCodec(m)).map((entry) => [entry.label, entry.count])
	);
	for (const { format } of localTrackFiles) {
		if (format) audioCounts.set(format, (audioCounts.get(format) ?? 0) + 1);
	}
	const audioCodecBreakdown = [...audioCounts.entries()]
		.map(([label, count]) => ({ label, count }))
		.sort((a, b) => b.count - a.count);
	const containerBreakdown = tallyLocalFiles((_q, m) => extractContainer(m));

	const syncedServersResult =
		enabledServerIds.length === 0
			? []
			: await db
					.select({ serverId: mediaServerSyncedItems.serverId })
					.from(mediaServerSyncedItems)
					.where(enabledFilter)
					.groupBy(mediaServerSyncedItems.serverId);
	const serversSynced = syncedServersResult.length;

	const sizeResult =
		enabledServerIds.length === 0
			? [{ total: 0 }]
			: await db
					.select({ total: sql<number>`coalesce(sum(${mediaServerSyncedItems.fileSize}), 0)` })
					.from(mediaServerSyncedItems)
					.where(playableFilter);
	const totalFileSize = sizeResult[0]?.total ?? 0;

	// Disabled servers are fully hidden from Storage Maintenance (not just
	// their data) - admins see disabled servers' status on the Media Servers
	// settings page instead, where re-enabling them lives.
	const serverStatuses = await Promise.all(
		servers
			.filter((server) => server.enabled)
			.map(async (server) => {
				const itemCount = await db
					.select({ count: sql<number>`count(*)` })
					.from(mediaServerSyncedItems)
					.where(sql`${mediaServerSyncedItems.serverId} = ${server.id}`);
				const lastRun = await db
					.select()
					.from(mediaServerSyncedRuns)
					.where(sql`${mediaServerSyncedRuns.serverId} = ${server.id}`)
					.orderBy(desc(mediaServerSyncedRuns.startedAt))
					.limit(1);
				return {
					serverId: server.id,
					serverName: server.name,
					serverType: server.serverType,
					itemCount: itemCount[0]?.count ?? 0,
					lastSyncAt: lastRun[0]?.completedAt ?? null,
					lastSyncStatus: lastRun[0]?.status ?? null,
					enabled: server.enabled ?? false
				};
			})
	);

	const insights = db
		.select()
		.from(storageInsights)
		.where(sql`${storageInsights.dismissedAt} IS NULL`)
		.orderBy(
			sql`CASE ${storageInsights.severity}
				WHEN 'critical' THEN 0
				WHEN 'warning' THEN 1
				WHEN 'info' THEN 2
				ELSE 3
			END`,
			storageInsights.insightType
		)
		.all();

	const allInsights = db
		.select()
		.from(storageInsights)
		.orderBy(
			sql`CASE ${storageInsights.dismissedAt} IS NULL WHEN 0 THEN 0 ELSE 1 END`,
			sql`CASE ${storageInsights.severity}
				WHEN 'critical' THEN 0
				WHEN 'warning' THEN 1
				WHEN 'info' THEN 2
				ELSE 3
			END`,
			storageInsights.insightType
		)
		.all();

	// Most Played is split by kind. Rows are grouped by TMDB id (falling back
	// to the title) so a title synced from several servers, or a show's many
	// episodes, is one ranked entry. A show's quality is its best episode's.
	const rankPlayed = (itemType: 'movie' | 'episode') => {
		if (enabledServerIds.length === 0) return [];
		const nameColumn =
			itemType === 'movie' ? mediaServerSyncedItems.title : mediaServerSyncedItems.seriesName;
		const groupKey = sql`coalesce(cast(${mediaServerSyncedItems.tmdbId} as text), ${nameColumn})`;
		return db
			.select({
				tmdbId: sql<number | null>`max(${mediaServerSyncedItems.tmdbId})`,
				title: sql<string | null>`max(${nameColumn})`,
				playCount: sql<number>`sum(${mediaServerSyncedItems.playCount})`,
				width: sql<number | null>`max(${mediaServerSyncedItems.width})`,
				height: sql<number | null>`max(${mediaServerSyncedItems.height})`
			})
			.from(mediaServerSyncedItems)
			.where(
				and(
					serverFilter,
					eq(mediaServerSyncedItems.itemType, itemType),
					sql`${mediaServerSyncedItems.playCount} > 0`
				)
			)
			.groupBy(groupKey)
			.orderBy(sql`sum(${mediaServerSyncedItems.playCount}) desc`)
			.limit(5)
			.all();
	};
	const playedMovieRows = rankPlayed('movie');
	const playedShowRows = rankPlayed('episode');

	// Link ranked titles to their library page when Cinephage tracks them.
	const tmdbIdsOf = (rows: Array<{ tmdbId: number | null }>) =>
		rows.map((r) => r.tmdbId).filter((id): id is number => typeof id === 'number');
	const movieTmdbIds = tmdbIdsOf(playedMovieRows);
	const showTmdbIds = tmdbIdsOf(playedShowRows);
	const movieIdByTmdb = new Map(
		(movieTmdbIds.length === 0
			? []
			: db
					.select({ id: movies.id, tmdbId: movies.tmdbId })
					.from(movies)
					.where(inArray(movies.tmdbId, movieTmdbIds))
					.all()
		).map((r) => [r.tmdbId, r.id])
	);
	const seriesIdByTmdb = new Map(
		(showTmdbIds.length === 0
			? []
			: db
					.select({ id: series.id, tmdbId: series.tmdbId })
					.from(series)
					.where(inArray(series.tmdbId, showTmdbIds))
					.all()
		).map((r) => [r.tmdbId, r.id])
	);

	const toPlayedItem =
		(kind: 'movie' | 'tv', ids: Map<number, string>) =>
		(row: (typeof playedMovieRows)[number]): RankedMediaItem => {
			const localId = row.tmdbId !== null ? ids.get(row.tmdbId) : undefined;
			return {
				title: row.title ?? 'Unknown',
				href: localId ? `/library/${kind}/${localId}` : null,
				playCount: Number(row.playCount ?? 0),
				resolution: heightToResolution(row.height, row.width)
			};
		};
	const topMovies = playedMovieRows.map(toPlayedItem('movie', movieIdByTmdb));
	const topShows = playedShowRows.map(toPlayedItem('tv', seriesIdByTmdb));

	// Unlike Most Played (which only a media server can report), file size is
	// Cinephage's own data - it has nothing to do with whether a media server
	// is connected, enabled, or synced. Source it straight from the local
	// movie/episode file records instead of mediaServerSyncedItems, so
	// Largest Files keeps working with zero media servers configured.
	const topMovieFiles = db
		.select({
			id: movies.id,
			title: movies.title,
			fileSize: movieFiles.size,
			quality: movieFiles.quality,
			mediaInfo: movieFiles.mediaInfo
		})
		.from(movieFiles)
		.innerJoin(movies, eq(movieFiles.movieId, movies.id))
		.where(sql`${movieFiles.size} IS NOT NULL`)
		.orderBy(desc(movieFiles.size))
		.limit(5)
		.all();
	const topEpisodeFiles = db
		.select({
			id: series.id,
			seriesName: series.title,
			fileSize: episodeFiles.size,
			quality: episodeFiles.quality,
			mediaInfo: episodeFiles.mediaInfo
		})
		.from(episodeFiles)
		.innerJoin(series, eq(episodeFiles.seriesId, series.id))
		.where(sql`${episodeFiles.size} IS NOT NULL`)
		.orderBy(desc(episodeFiles.size))
		.limit(5)
		.all();
	const describeLargest = (
		f: (typeof topMovieFiles)[number] | (typeof topEpisodeFiles)[number],
		title: string,
		href: string
	): RankedMediaItem => ({
		title,
		href,
		fileSize: f.fileSize,
		// The stored parsed resolution wins over raw probed height, which
		// mislabels cropped widescreen encodes.
		resolution: extractResolution(
			f.quality as Parameters<typeof extractResolution>[0],
			f.mediaInfo as Parameters<typeof extractResolution>[1]
		),
		videoCodec: extractVideoCodec(
			f.quality as Parameters<typeof extractVideoCodec>[0],
			f.mediaInfo as Parameters<typeof extractVideoCodec>[1]
		)
	});
	const topTrackFiles = db
		.select({
			albumId: albums.id,
			albumTitle: albums.title,
			artistName: artists.name,
			trackTitle: tracks.title,
			fileSize: trackFiles.sizeBytes,
			format: trackFiles.format,
			bitDepth: trackFiles.bitDepth,
			sampleRateHz: trackFiles.sampleRateHz,
			bitrateKbps: trackFiles.bitrateKbps
		})
		.from(trackFiles)
		.innerJoin(albums, eq(trackFiles.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.leftJoin(tracks, eq(trackFiles.trackId, tracks.id))
		.where(sql`${trackFiles.sizeBytes} IS NOT NULL`)
		.orderBy(desc(trackFiles.sizeBytes))
		.limit(5)
		.all();
	const largestTracks: RankedMediaItem[] = topTrackFiles.map((f) => ({
		title: `${f.artistName} - ${f.trackTitle ?? f.albumTitle}`,
		href: `/library/music/${f.albumId}`,
		fileSize: f.fileSize,
		resolution: audioQualityLabel(f),
		videoCodec: f.format
	}));
	const largestItems = [
		...largestTracks,
		...topMovieFiles.map((f) => describeLargest(f, f.title, `/library/movie/${f.id}`)),
		...topEpisodeFiles.map((f) => describeLargest(f, f.seriesName, `/library/tv/${f.id}`))
	]
		.sort((a, b) => (b.fileSize ?? 0) - (a.fileSize ?? 0))
		.slice(0, 5);

	return {
		mediaServerStats: {
			totalPlays,
			uniqueItems,
			serversSynced,
			totalFileSize,
			resolutionBreakdown,
			codecBreakdown,
			hdrBreakdown,
			audioCodecBreakdown,
			containerBreakdown,
			music
		},
		serverStatuses,
		servers,
		insights,
		allInsights,
		topMovies,
		topShows,
		largestItems
	};
};
