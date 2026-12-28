/**
 * The one track card shape the listening API serves.
 *
 * Home shelves, recents, playlists, the queue seed and radio all return the
 * same projection so the player renders one kind of entry and never has to
 * remember which endpoint gave it a track. Cover URLs are app-relative paths
 * (the player prefixes its own origin); `hasFile` and `streamSource` together
 * say whether a track is playable: `hasFile || streamSource !== null`.
 */
import { and, asc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, mediaItems, tracks } from '#lib/server/db/schema.js';

export interface MusicTrackCard {
	id: string;
	title: string;
	artistId: string;
	artistName: string;
	albumId: string;
	albumTitle: string;
	year: number | null;
	duration: number | null;
	discNumber: number | null;
	trackNumber: number | null;
	position: number | null;
	hasFile: boolean;
	streamSource: string | null;
	coverUrl: string | null;
}

interface CardRow {
	id: string;
	title: string;
	artistId: string;
	artistName: string;
	albumId: string;
	albumTitle: string;
	year: number | null;
	duration: number | null;
	discNumber: number | null;
	trackNumber: number | null;
	position: number | null;
	hasFile: boolean | null;
	streamSource: string | null;
	coverPath: string | null;
	releaseMbid: string | null;
	providerRefs: unknown;
}

/** The album has art worth requesting when one of its three sources is set. */
export function albumHasCover(row: {
	coverPath: string | null;
	releaseMbid: string | null;
	providerRefs: unknown;
}): boolean {
	const deezer = (row.providerRefs as { deezer?: unknown } | null)?.deezer;
	return Boolean(row.coverPath ?? row.releaseMbid ?? deezer);
}

export function albumCoverUrl(albumId: string, hasCover: boolean): string | null {
	return hasCover ? `/api/music/albums/${albumId}/cover` : null;
}

export function mapTrackCard(row: CardRow): MusicTrackCard {
	return {
		id: row.id,
		title: row.title,
		artistId: row.artistId,
		artistName: row.artistName,
		albumId: row.albumId,
		albumTitle: row.albumTitle,
		year: row.year,
		duration: row.duration,
		discNumber: row.discNumber,
		trackNumber: row.trackNumber,
		position: row.position,
		hasFile: Boolean(row.hasFile),
		streamSource: row.streamSource,
		coverUrl: albumCoverUrl(row.albumId, albumHasCover(row))
	};
}

function selectCards() {
	return db
		.select({
			id: tracks.id,
			title: tracks.title,
			artistId: artists.id,
			artistName: artists.name,
			albumId: albums.id,
			albumTitle: albums.title,
			year: albums.year,
			duration: tracks.duration,
			discNumber: tracks.discNumber,
			trackNumber: tracks.trackNumber,
			position: tracks.position,
			hasFile: tracks.hasFile,
			streamSource: albums.streamSource,
			coverPath: albums.coverPath,
			releaseMbid: albums.releaseMbid,
			providerRefs: mediaItems.providerRefs
		})
		.from(tracks)
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId));
}

/** Album tracklist in play order (disc, then track number, then position). */
export function listTrackCardsForAlbum(albumId: string): MusicTrackCard[] {
	return selectCards()
		.where(eq(tracks.albumId, albumId))
		.orderBy(asc(tracks.position), asc(tracks.discNumber), asc(tracks.trackNumber))
		.all()
		.map(mapTrackCard);
}

/** An artist's discography in play order: album year, disc, track. */
export function listTrackCardsForArtist(artistId: string): MusicTrackCard[] {
	return selectCards()
		.where(eq(albums.artistId, artistId))
		.orderBy(
			asc(albums.year),
			asc(albums.title),
			asc(tracks.discNumber),
			asc(tracks.trackNumber),
			asc(tracks.position)
		)
		.all()
		.map(mapTrackCard);
}

/** Cards for ids, in the caller's order; unknown ids are dropped. */
export function listTrackCardsByIds(ids: string[]): MusicTrackCard[] {
	const unique = [...new Set(ids)].filter(Boolean);
	if (unique.length === 0) return [];
	const byId = new Map(
		selectCards()
			.where(inArray(tracks.id, unique))
			.all()
			.map((row) => [row.id, mapTrackCard(row)])
	);
	return ids.map((id) => byId.get(id)).filter((card): card is MusicTrackCard => Boolean(card));
}

export function getTrackCard(trackId: string): MusicTrackCard | null {
	const row = selectCards().where(eq(tracks.id, trackId)).get();
	return row ? mapTrackCard(row) : null;
}

/** Playable tracks (a local file, or a stream-backed album) by artist. */
export function listPlayableTrackCardsForArtists(artistIds: string[]): MusicTrackCard[] {
	const unique = [...new Set(artistIds)].filter(Boolean);
	if (unique.length === 0) return [];
	return selectCards()
		.where(
			and(
				inArray(albums.artistId, unique),
				or(eq(tracks.hasFile, true), isNotNull(albums.streamSource))
			)
		)
		.orderBy(asc(albums.year), asc(albums.title), asc(tracks.discNumber), asc(tracks.trackNumber))
		.all()
		.map(mapTrackCard);
}
