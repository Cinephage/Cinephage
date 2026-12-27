/**
 * What the library holds for a Discover music page.
 *
 * Kept out of the page cache in `detail.ts`: downloads and imports change these
 * answers without invalidating it.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, tracks } from '#lib/server/db/schema.js';
import { coreTitle, normalizeForMatch } from './track-matching.js';
import { musicAlbumService } from './MusicAlbumService.js';
import { musicArtistService } from './MusicArtistService.js';
import { musicTrackService } from './MusicTrackService.js';
import type { HiddenLibraries } from '#lib/server/library/visibility.js';

interface PageTrack {
	title: string;
	discNumber: number;
	trackNumber: number | null;
}

/**
 * For each page track, the id of the library track that can be played for it,
 * or null. Matched by title (then by the title without its "(Remastered)" style
 * suffix), and by position only when neither does. A library track is claimed
 * once.
 */
export function matchPlayableTracks(
	albumId: string,
	pageTracks: PageTrack[]
): Array<string | null> {
	const album = db
		.select({ streamSource: albums.streamSource })
		.from(albums)
		.where(eq(albums.id, albumId))
		.get();
	if (!album) return pageTracks.map(() => null);

	const playable = db
		.select({
			id: tracks.id,
			title: tracks.title,
			discNumber: tracks.discNumber,
			trackNumber: tracks.trackNumber,
			hasFile: tracks.hasFile
		})
		.from(tracks)
		.where(eq(tracks.albumId, albumId))
		.all()
		// A stream-backed album has no files of its own but every track plays.
		.filter((track) => track.hasFile || album.streamSource);

	const matched: Array<string | null> = pageTracks.map(() => null);
	const claimed = new Set<string>();
	const passes: Array<(page: PageTrack, track: (typeof playable)[number]) => boolean> = [
		(page, track) => normalizeForMatch(page.title) === normalizeForMatch(track.title),
		(page, track) => coreTitle(page.title) === coreTitle(track.title),
		(page, track) =>
			page.discNumber === (track.discNumber ?? 1) && page.trackNumber === track.trackNumber
	];
	for (const matches of passes) {
		pageTracks.forEach((page, index) => {
			if (matched[index]) return;
			const hit = playable.find((track) => !claimed.has(track.id) && matches(page, track));
			if (!hit) return;
			claimed.add(hit.id);
			matched[index] = hit.id;
		});
	}
	return matched;
}

/** The library's facts about one artist, as its artist page header states them. */
export function artistLibraryFacts(artistId: string, hidden?: HiddenLibraries) {
	const artist = musicArtistService.getArtist(artistId);
	if (!artist) return null;
	const songs = musicTrackService.listTracks({ artistId, hidden });
	const present = songs.filter((song) => song.hasFile || song.streamSource);
	const owned = musicAlbumService.listAlbums({ artistId, hidden });
	return {
		added: artist.added,
		artistType: artist.artistType,
		country: artist.country,
		genres: artist.genres,
		mbid: artist.mbid,
		albumCount: owned.length,
		// The same test the library artist page applies.
		inLibraryCount: owned.filter((album) => album.hasFile || album.streamSource).length,
		songCount: songs.length,
		fileStats: {
			count: present.length,
			sizeBytes: present.reduce((sum, song) => sum + (song.file?.sizeBytes ?? 0), 0),
			durationSeconds: present.reduce((sum, song) => sum + (song.duration ?? 0), 0)
		}
	};
}
