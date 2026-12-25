/**
 * Music home, server-driven (Plexamp-style hubs, one generic shape).
 *
 * The player renders whatever this returns, in order, and gains new rows
 * without a client change. The home carries three things: library counts, one
 * featured album (a recent play, or a deterministic album of the day), and the
 * shelves. Mixes are computed from the playable catalogue in `mixes.ts`; the
 * recommendation shelves from the discovery research slot in here later.
 */
import { createHash } from 'node:crypto';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	mediaItems,
	musicPlaylists,
	musicPlayState,
	tracks
} from '#lib/server/db/schema.js';
import { buildDailyMixes, currentMixDay, summarizeMixes, type MusicMixSummary } from './mixes.js';
import {
	albumCoverUrl,
	albumHasCover,
	listTrackCardsByIds,
	type MusicTrackCard
} from './track-cards.js';
import { listRecentAlbumIds, listRecentTracks } from './listening.js';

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

export interface MusicHomeHero {
	album: MusicAlbumCard;
	/** Why this album is featured: "Album of the day" or "Continue listening". */
	label: string;
}

export interface MusicShelvesMeta {
	albums: number;
	artists: number;
	tracks: number;
	playlists: number;
}

export interface MusicShelf {
	id: string;
	title: string;
	subtitle?: string;
	kind: 'albums' | 'artists' | 'tracks' | 'mixes';
	/** `grid` is the compact resume tiles; the default is a horizontal rail. */
	layout?: 'rail' | 'grid';
	items: Array<MusicAlbumCard | MusicArtistCard | MusicTrackCard | MusicMixSummary>;
}

export interface MusicHome {
	counts: MusicShelvesMeta;
	hero: MusicHomeHero | null;
	shelves: MusicShelf[];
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

function shaKey(...parts: string[]): string {
	return createHash('sha256').update(parts.join('|')).digest('hex');
}

/**
 * The "album of the day": a deterministic pick for this user and day, stable
 * across reloads and different between users. Falls back to the whole library so
 * a library added today still has a featured album.
 */
function dailyAlbum(userId: string, day: string): MusicAlbumCard | null {
	const rows = db.select({ id: albums.id }).from(albums).where(playableAlbum).all();
	if (rows.length === 0) return null;
	let bestId = '';
	let bestHash = '';
	for (const row of rows) {
		const digest = shaKey(day, userId, row.id);
		if (!bestHash || digest < bestHash) {
			bestHash = digest;
			bestId = row.id;
		}
	}
	return albumCardsByIds([bestId])[0] ?? null;
}

function libraryCounts(userId: string): MusicShelvesMeta {
	const albumTotal = db.select({ value: count() }).from(albums).where(playableAlbum).get();
	const artistTotal = db
		.select({ value: sql<number>`count(distinct ${artists.id})` })
		.from(artists)
		.innerJoin(albums, eq(albums.artistId, artists.id))
		.where(playableAlbum)
		.get();
	const trackTotal = db
		.select({ value: count() })
		.from(tracks)
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.where(or(eq(tracks.hasFile, true), isNotNull(albums.streamSource)))
		.get();
	const playlistTotal = db
		.select({ value: count() })
		.from(musicPlaylists)
		.where(eq(musicPlaylists.ownerUserId, userId))
		.get();
	return {
		albums: Number(albumTotal?.value ?? 0),
		artists: Number(artistTotal?.value ?? 0),
		tracks: Number(trackTotal?.value ?? 0),
		playlists: Number(playlistTotal?.value ?? 0)
	};
}

function onRepeatTracks(userId: string, limit: number): MusicTrackCard[] {
	const rows = db
		.select({ trackId: musicPlayState.trackId })
		.from(musicPlayState)
		.where(and(eq(musicPlayState.userId, userId), gte(musicPlayState.playCount, 2)))
		.orderBy(desc(musicPlayState.playCount), desc(musicPlayState.lastPlayedAt))
		.limit(limit)
		.all();
	return listTrackCardsByIds(rows.map((row) => row.trackId));
}

/**
 * Albums the home has not already featured, ordered by a per-day hash so the
 * shelf changes once a day instead of on every load. Picks round-robin across
 * artists so one big discography cannot fill the shelf.
 */
function deeperAlbums(
	userId: string,
	day: string,
	excludeIds: Set<string>,
	limit: number
): MusicAlbumCard[] {
	const rows = db
		.select({ id: albums.id, artistId: albums.artistId })
		.from(albums)
		.where(playableAlbum)
		.all()
		.filter((row) => !excludeIds.has(row.id));
	if (rows.length === 0) return [];

	const byArtist = new Map<string, Array<{ id: string; key: string }>>();
	for (const row of rows) {
		const list = byArtist.get(row.artistId) ?? [];
		list.push({ id: row.id, key: shaKey(day, 'dig', userId, row.id) });
		byArtist.set(row.artistId, list);
	}
	const artistQueues = [...byArtist.entries()]
		.map(([artistId, list]) => ({
			key: shaKey(day, 'dig-artist', userId, artistId),
			list: list.sort((a, b) => a.key.localeCompare(b.key))
		}))
		.sort((a, b) => a.key.localeCompare(b.key));

	const picks: string[] = [];
	for (let round = 0; picks.length < limit; round += 1) {
		let added = false;
		for (const queue of artistQueues) {
			const item = queue.list[round];
			if (!item) continue;
			picks.push(item.id);
			added = true;
			if (picks.length >= limit) break;
		}
		if (!added) break;
	}
	return albumCardsByIds(picks);
}

/** The music home: counts, one featured album and the shelves in render order. */
export function getMusicHome(userId: string, now = new Date()): MusicHome {
	const day = currentMixDay(now);
	const shelves: MusicShelf[] = [];
	const seenAlbumIds = new Set<string>();

	const recentIds = listRecentAlbumIds(userId, 6);
	const recent = albumCardsByIds(recentIds);
	for (const album of recent) seenAlbumIds.add(album.id);

	const heroAlbum = recent[0] ?? dailyAlbum(userId, day);
	const hero: MusicHomeHero | null = heroAlbum
		? {
				album: heroAlbum,
				label: recent.length > 0 ? 'Continue listening' : 'Album of the day'
			}
		: null;
	if (heroAlbum) seenAlbumIds.add(heroAlbum.id);

	if (recent.length > 0) {
		shelves.push({
			id: 'recently-played',
			title: 'Jump back in',
			kind: 'albums',
			layout: 'grid',
			items: recent
		});
	}

	const mixes = summarizeMixes(buildDailyMixes(day));
	if (mixes.length > 0) {
		shelves.push({ id: 'mixes', title: 'Made for you', kind: 'mixes', items: mixes });
	}

	const recentTracks = listRecentTracks(userId, 5);
	if (recentTracks.length > 0) {
		shelves.push({
			id: 'recent-tracks',
			title: 'Recently played',
			kind: 'tracks',
			items: recentTracks
		});
	}

	const repeat = onRepeatTracks(userId, 5);
	if (repeat.length >= 3) {
		shelves.push({ id: 'on-repeat', title: 'On repeat', kind: 'tracks', items: repeat });
	}

	const added = recentlyAddedAlbums(12);
	if (added.length > 0) {
		for (const album of added) seenAlbumIds.add(album.id);
		shelves.push({ id: 'recently-added', title: 'Recently added', kind: 'albums', items: added });
	}

	const artistCards = artistShelf(12);
	if (artistCards.length > 0) {
		shelves.push({ id: 'artists', title: 'Artists', kind: 'artists', items: artistCards });
	}

	const deeper = deeperAlbums(userId, day, seenAlbumIds, 12);
	if (deeper.length > 0) {
		shelves.push({
			id: 'from-library',
			title: 'From your library',
			subtitle: 'A fresh shuffle of your albums, every day',
			kind: 'albums',
			items: deeper
		});
	}

	return { counts: libraryCounts(userId), hero, shelves };
}
