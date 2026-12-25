/**
 * Music home shelves, server-driven (Plexamp-style hubs, one generic shape).
 *
 * The player renders whatever shelves this returns, in order, and gains new
 * rows without a client change. v1 uses data the library already has: the
 * user's recent plays (see `listening.ts`), playable albums by add date, and
 * artists by catalogue size. Recommendation shelves from the 2026-12-25
 * discovery research slot in here later.
 */
import { and, asc, count, desc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, mediaItems } from '#lib/server/db/schema.js';
import { albumCoverUrl, albumHasCover } from './track-cards.js';
import { listRecentAlbumIds } from './listening.js';

export interface MusicAlbumCard {
	id: string;
	title: string;
	artistId: string;
	artistName: string;
	year: number | null;
	trackCount: number | null;
	duration: number | null;
	hasFile: boolean;
	coverUrl: string | null;
}

export interface MusicArtistCard {
	id: string;
	name: string;
	albumCount: number;
	imageUrl: string;
}

export interface MusicShelf {
	id: string;
	title: string;
	kind: 'albums' | 'artists' | 'tracks';
	items: Array<MusicAlbumCard | MusicArtistCard | unknown>;
}

const playableAlbum = or(eq(albums.hasFile, true), isNotNull(albums.streamSource));

function albumSelect() {
	return db
		.select({
			id: albums.id,
			title: albums.title,
			artistId: artists.id,
			artistName: artists.name,
			year: albums.year,
			trackCount: albums.trackCount,
			duration: albums.duration,
			hasFile: albums.hasFile,
			coverPath: albums.coverPath,
			releaseMbid: albums.releaseMbid,
			providerRefs: mediaItems.providerRefs
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId));
}

function mapAlbumCard(row: {
	id: string;
	title: string;
	artistId: string;
	artistName: string;
	year: number | null;
	trackCount: number | null;
	duration: number | null;
	hasFile: boolean | null;
	coverPath: string | null;
	releaseMbid: string | null;
	providerRefs: unknown;
}): MusicAlbumCard {
	return {
		id: row.id,
		title: row.title,
		artistId: row.artistId,
		artistName: row.artistName,
		year: row.year,
		trackCount: row.trackCount,
		duration: row.duration,
		hasFile: Boolean(row.hasFile),
		coverUrl: albumCoverUrl(row.id, albumHasCover(row))
	};
}

function albumCardsByIds(ids: string[]): MusicAlbumCard[] {
	const unique = [...new Set(ids)].filter(Boolean);
	if (unique.length === 0) return [];
	const byId = new Map(
		albumSelect()
			.where(and(inArray(albums.id, unique), playableAlbum))
			.all()
			.map((row) => [row.id, mapAlbumCard(row)])
	);
	return ids.map((id) => byId.get(id)).filter((card): card is MusicAlbumCard => Boolean(card));
}

function recentlyAddedAlbums(limit: number): MusicAlbumCard[] {
	return albumSelect()
		.where(playableAlbum)
		.orderBy(desc(albums.added), asc(albums.title))
		.limit(limit)
		.all()
		.map(mapAlbumCard);
}

function artistShelf(limit: number): MusicArtistCard[] {
	// Only artists with something playable belong on the player-speaking home;
	// an artist with nothing but missing albums has no music to start.
	const rows = db
		.select({ id: artists.id, name: artists.name, albumCount: count(albums.id) })
		.from(artists)
		.innerJoin(albums, eq(albums.artistId, artists.id))
		.where(playableAlbum)
		.groupBy(artists.id)
		.orderBy(desc(count(albums.id)), asc(artists.name))
		.limit(limit)
		.all();
	return rows.map((row) => ({
		id: row.id,
		name: row.name,
		albumCount: Number(row.albumCount),
		imageUrl: `/api/music/artists/${row.id}/image`
	}));
}

/** The music home: shelves in the order the player should render them. */
export function getMusicHome(userId: string): { shelves: MusicShelf[] } {
	const shelves: MusicShelf[] = [];

	const recentIds = listRecentAlbumIds(userId, 12);
	const recent = albumCardsByIds(recentIds);
	if (recent.length > 0) {
		shelves.push({
			id: 'recently-played',
			title: 'Recently played',
			kind: 'albums',
			items: recent
		});
	}

	const added = recentlyAddedAlbums(12);
	if (added.length > 0) {
		shelves.push({ id: 'recently-added', title: 'Recently added', kind: 'albums', items: added });
	}

	const artistCards = artistShelf(12);
	if (artistCards.length > 0) {
		shelves.push({ id: 'artists', title: 'Artists', kind: 'artists', items: artistCards });
	}

	return { shelves };
}
