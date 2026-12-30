/**
 * Which libraries an account may see.
 *
 * An admin hides libraries per account. What is stored is what is hidden, so a
 * library nobody decided about, such as a new one, is visible. Admins see all
 * of them, whatever is stored for their account.
 *
 * A hidden title must read as one that is not there: lists leave it out with
 * the conditions below, and `isHidden` answers for a single id.
 */

import { and, eq, exists, not, notExists, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	requests,
	series,
	subtitles,
	tracks,
	userHiddenLibraries
} from '#lib/server/db/schema.js';

export type HiddenLibraries = ReadonlySet<string>;

export const NOTHING_HIDDEN: HiddenLibraries = new Set();

export interface Viewer {
	id: string;
	role?: string | null;
}

export function hiddenLibrariesFor(viewer: Viewer | null | undefined): HiddenLibraries {
	if (!viewer || viewer.role === 'admin') return NOTHING_HIDDEN;
	return new Set(hiddenLibraryIds(viewer.id));
}

/** What is stored for an account, also while its role makes it moot. */
export function hiddenLibraryIds(userId: string): string[] {
	return db
		.select({ libraryId: userHiddenLibraries.libraryId })
		.from(userHiddenLibraries)
		.where(eq(userHiddenLibraries.userId, userId))
		.all()
		.map((row) => row.libraryId);
}

export function setHiddenLibraries(userId: string, libraryIds: string[]): void {
	db.transaction((tx) => {
		tx.delete(userHiddenLibraries).where(eq(userHiddenLibraries.userId, userId)).run();
		const rows = [...new Set(libraryIds)].map((libraryId) => ({ userId, libraryId }));
		if (rows.length > 0) tx.insert(userHiddenLibraries).values(rows).run();
	});
}

/**
 * True when a row's library is not hidden. A row without one belongs to the
 * library of its root folder, else to the default one of its kind.
 */
function inVisibleLibrary(
	row: { libraryId: SQLWrapper; rootFolderId: SQLWrapper },
	mediaType: 'movie' | 'tv' | 'music',
	hidden: HiddenLibraries
): SQL | undefined {
	if (hidden.size === 0) return undefined;
	const ids = sql.join(
		[...hidden].map((id) => sql`${id}`),
		sql`, `
	);
	return sql`coalesce(${row.libraryId}, (select lrf.library_id from library_root_folders lrf where lrf.root_folder_id = ${row.rootFolderId} limit 1), (select l.id from libraries l where l.media_type = ${mediaType} and l.is_default = 1 limit 1), '') not in (${ids})`;
}

/** Conditions for a query over the table; undefined when nothing is hidden. */
export const visibleMovie = (hidden: HiddenLibraries) => inVisibleLibrary(movies, 'movie', hidden);
export const visibleSeries = (hidden: HiddenLibraries) => inVisibleLibrary(series, 'tv', hidden);
export const visibleAlbum = (hidden: HiddenLibraries) => inVisibleLibrary(albums, 'music', hidden);

/** The same for `albums` under an alias, as ` and ...` to append in raw SQL. */
export function andVisibleAlbum(alias: string, hidden: HiddenLibraries): SQL {
	const condition = inVisibleLibrary(
		{
			libraryId: sql.raw(`${alias}.library_id`),
			rootFolderId: sql.raw(`${alias}.root_folder_id`)
		},
		'music',
		hidden
	);
	return condition ? sql` and ${condition}` : sql``;
}

/** An artist shows through an album; one without albums, by its own library. */
export function visibleArtist(hidden: HiddenLibraries): SQL | undefined {
	if (hidden.size === 0) return undefined;
	const own = db
		.select({ one: sql`1` })
		.from(albums)
		.where(eq(albums.artistId, artists.id));
	const visible = db
		.select({ one: sql`1` })
		.from(albums)
		.where(and(eq(albums.artistId, artists.id), visibleAlbum(hidden)));
	return or(exists(visible), and(notExists(own), inVisibleLibrary(artists, 'music', hidden)));
}

/** A viewer's own requests, and those of others for titles that are not hidden. */
export function visibleRequest(viewer: Viewer): SQL | undefined {
	const hidden = hiddenLibrariesFor(viewer);
	if (hidden.size === 0) return undefined;
	const one = { one: sql`1` };
	const movie = db
		.select(one)
		.from(movies)
		.where(and(eq(movies.tmdbId, requests.tmdbId), not(visibleMovie(hidden)!)));
	const show = db
		.select(one)
		.from(series)
		.where(and(eq(series.tmdbId, requests.tmdbId), not(visibleSeries(hidden)!)));
	const album = db
		.select(one)
		.from(albums)
		.where(
			and(
				or(eq(albums.id, requests.albumId), eq(albums.mbid, requests.mbid)),
				not(visibleAlbum(hidden)!)
			)
		);
	return or(
		eq(requests.requestedBy, viewer.id),
		and(eq(requests.mediaType, 'movie'), notExists(movie)),
		and(eq(requests.mediaType, 'series'), notExists(show)),
		and(eq(requests.mediaType, 'music'), notExists(album))
	);
}

export type HideableKind =
	| 'movie'
	| 'series'
	| 'episode'
	| 'album'
	| 'artist'
	| 'movieFile'
	| 'episodeFile'
	| 'track'
	| 'subtitle';

/** Whether an id names something in a hidden library. Unknown ids are not hidden. */
export function isHidden(kind: HideableKind, id: string, hidden: HiddenLibraries): boolean {
	if (hidden.size === 0) return false;
	const movie = () => not(visibleMovie(hidden)!);
	const show = () => not(visibleSeries(hidden)!);
	const album = () => not(visibleAlbum(hidden)!);
	const found = sql<number>`1`;

	switch (kind) {
		case 'movie':
			return Boolean(
				db
					.select({ found })
					.from(movies)
					.where(and(eq(movies.id, id), movie()))
					.get()
			);
		case 'series':
			return Boolean(
				db
					.select({ found })
					.from(series)
					.where(and(eq(series.id, id), show()))
					.get()
			);
		case 'episode':
			return Boolean(
				db
					.select({ found })
					.from(episodes)
					.innerJoin(series, eq(episodes.seriesId, series.id))
					.where(and(eq(episodes.id, id), show()))
					.get()
			);
		case 'album':
			return Boolean(
				db
					.select({ found })
					.from(albums)
					.where(and(eq(albums.id, id), album()))
					.get()
			);
		case 'artist':
			return Boolean(
				db
					.select({ found })
					.from(artists)
					.where(and(eq(artists.id, id), not(visibleArtist(hidden)!)))
					.get()
			);
		case 'movieFile':
			return Boolean(
				db
					.select({ found })
					.from(movieFiles)
					.innerJoin(movies, eq(movieFiles.movieId, movies.id))
					.where(and(eq(movieFiles.id, id), movie()))
					.get()
			);
		case 'episodeFile':
			return Boolean(
				db
					.select({ found })
					.from(episodeFiles)
					.innerJoin(series, eq(episodeFiles.seriesId, series.id))
					.where(and(eq(episodeFiles.id, id), show()))
					.get()
			);
		case 'track':
			return Boolean(
				db
					.select({ found })
					.from(tracks)
					.innerJoin(albums, eq(tracks.albumId, albums.id))
					.where(and(eq(tracks.id, id), album()))
					.get()
			);
		case 'subtitle': {
			const row = db
				.select({ movieId: subtitles.movieId, episodeId: subtitles.episodeId })
				.from(subtitles)
				.where(eq(subtitles.id, id))
				.get();
			if (row?.movieId) return isHidden('movie', row.movieId, hidden);
			return row?.episodeId ? isHidden('episode', row.episodeId, hidden) : false;
		}
	}
}

/** The library file kinds as the playback routes name them. */
export function isFileHidden(kind: string, fileId: string, hidden: HiddenLibraries): boolean {
	return isHidden(kind === 'episode' ? 'episodeFile' : 'movieFile', fileId, hidden);
}

/** Whether a TMDB title is in the library but hidden. */
export function isTmdbTitleHidden(
	mediaType: 'movie' | 'series',
	tmdbId: number,
	hidden: HiddenLibraries
): boolean {
	if (hidden.size === 0) return false;
	const table = mediaType === 'movie' ? movies : series;
	const visible = mediaType === 'movie' ? visibleMovie(hidden)! : visibleSeries(hidden)!;
	return Boolean(
		db
			.select({ found: sql<number>`1` })
			.from(table)
			.where(and(eq(table.tmdbId, tmdbId), not(visible)))
			.get()
	);
}

/** Routes that name one title in their path, and what the parameter is an id of. */
const TITLE_ROUTES: ReadonlyArray<[prefix: string, kind: HideableKind, param: string]> = [
	['/library/movie/[id]', 'movie', 'id'],
	['/library/tv/[id]', 'series', 'id'],
	['/library/music/artist/[id]', 'artist', 'id'],
	['/library/music/[id]', 'album', 'id'],
	['/api/library/movies/[id]', 'movie', 'id'],
	['/api/library/series/[id]', 'series', 'id'],
	['/api/music/albums/[id]', 'album', 'id'],
	['/api/music/artists/[id]', 'artist', 'id'],
	['/api/streaming/library/movie/[fileId]', 'movieFile', 'fileId'],
	['/api/streaming/library/episode/[fileId]', 'episodeFile', 'fileId'],
	['/api/streaming/music/track/[id]', 'track', 'id'],
	['/api/playback/subtitles/[subtitleId]', 'subtitle', 'subtitleId']
];

/**
 * Whether a request asks for one hidden title by its address. Checked for every
 * request in `hooks.server.ts`, so that a route added under one of these paths
 * is covered too. Ids in a query or a body are for the route itself to check.
 */
export function asksForHiddenTitle(
	routeId: string | null,
	params: Partial<Record<string, string>>,
	hidden: HiddenLibraries
): boolean {
	if (hidden.size === 0 || !routeId) return false;
	if (routeId.startsWith('/api/playback/trickplay/[kind]/[fileId]')) {
		return isFileHidden(params.kind ?? '', params.fileId ?? '', hidden);
	}
	const route = TITLE_ROUTES.find(
		([prefix]) => routeId === prefix || routeId.startsWith(`${prefix}/`)
	);
	return route ? isHidden(route[1], params[route[2]] ?? '', hidden) : false;
}
