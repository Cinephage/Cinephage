import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types.js';
import { musicBackTarget } from '#lib/server/music/back-target.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { musicArtistService } from '#lib/server/music/MusicArtistService.js';
import { musicTrackService } from '#lib/server/music/MusicTrackService.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { describeMusicLocation, listMusicRootFolders } from '#lib/server/music/music-relocate.js';
import { fetchDeezerArtistSupplement } from '#lib/server/music/detail.js';
import { shuffle } from '#lib/utils/array.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

/**
 * One artist's shelf: the artist row, its albums and the songs inside them.
 *
 * The artist is a library entity here, not a MusicBrainz lookup - this page is
 * reached from the library grid, and a slow upstream must never stand between
 * the owner and their own records. Albums carry their tracklists so the page
 * can expand one in place, the way a series page expands a season.
 */
export const load: PageServerLoad = async ({ locals, params }) => {
	let artist = musicArtistService.getArtist(params.id);
	if (!artist) error(404, 'Artist not found');

	// Type, country and genres are MusicBrainz fields the row is created
	// without. Fill them once, but never let a slow upstream hold the page: the
	// lookup gets a bounded wait and the page renders from what is stored.
	if (artist.mbid && (!artist.artistType || (artist.genres?.length ?? 0) === 0)) {
		await Promise.race([
			musicArtistService.ensureMetadata(artist.id, artist.mbid).catch(() => undefined),
			new Promise((resolve) => setTimeout(resolve, 1500))
		]);
		artist = musicArtistService.getArtist(params.id) ?? artist;
	}

	const hidden = hiddenLibrariesFor(locals.user);
	const albums = musicAlbumService.listAlbums({ artistId: artist.id, hidden });
	const songs = musicTrackService.listTracks({ artistId: artist.id, hidden });
	const byAlbum = new Map<string, typeof songs>();
	for (const song of songs) {
		byAlbum.set(song.albumId, [...(byAlbum.get(song.albumId) ?? []), song]);
	}

	const inheritedProfile = musicProfileService.resolveLibraryDefault(artist.libraryId);

	// Live Deezer facts the stored artist row has none of: fan count, the
	// artist's own picture, related artists, and whether a confident match
	// exists at all (decides the hero's Deezer link vs. a search fallback).
	const supplement = await fetchDeezerArtistSupplement(artist.name);

	// Deezer's related-artist list is usually bigger than the five shown - the
	// pool itself is cached (fetchDeezerArtistSupplement), but which five come
	// from it is picked fresh per request, so reloading the page surfaces a
	// different slice instead of always the same five names.
	const similarArtists = shuffle(supplement.similarArtists).slice(0, 5);

	const presentSongs = songs.filter((song) => song.hasFile || song.streamSource);
	const fileStats = {
		count: presentSongs.length,
		sizeBytes: presentSongs.reduce((sum, song) => sum + (song.file?.sizeBytes ?? 0), 0),
		durationSeconds: presentSongs.reduce((sum, song) => sum + (song.duration ?? 0), 0)
	};

	return {
		back: await musicBackTarget(artist.libraryId),
		artist: {
			...artist,
			fans: supplement.fans
		},
		deezerUrl: supplement.deezerId
			? `https://www.deezer.com/artist/${supplement.deezerId}`
			: `https://www.deezer.com/search/${encodeURIComponent(artist.name)}`,
		/** Null when there is no confident Deezer match - the "browse Discover
		 *  via Deezer" option only shows up when there is somewhere for it to go. */
		deezerArtistId: supplement.deezerId,
		similarArtists,
		location: describeMusicLocation('artist', artist.id),
		rootFolders: listMusicRootFolders(),
		qualityProfiles: musicProfileService.list().map((profile) => ({
			id: profile.id,
			name: profile.name
		})),
		inheritedProfile: { id: inheritedProfile.id, name: inheritedProfile.name },
		albums: albums.map((album) => ({ ...album, tracks: byAlbum.get(album.id) ?? [] })),
		songs,
		fileStats,
		counts: {
			albums: albums.length,
			inLibrary: albums.filter((album) => album.hasFile || album.streamSource).length,
			songs: songs.length,
			songsWithFile: songs.filter((song) => song.hasFile).length
		}
	};
};
