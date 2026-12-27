import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types.js';
import { musicBackTarget } from '#lib/server/music/back-target.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';
import { describeMusicLocation, listMusicRootFolders } from '#lib/server/music/music-relocate.js';
import { deriveFeaturedArtists } from '#lib/components/music/music-card.js';
import { shuffle } from '#lib/utils/array.js';
import {
	fetchDeezerAlbumSupplement,
	fetchDeezerSimilarArtists,
	findDeezerAlbumId
} from '#lib/server/music/detail.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

/** One album with its tracklist, and the collaborators its credits name. */
export const load: PageServerLoad = async ({ locals, params }) => {
	const album = musicAlbumService.getAlbum(params.id);
	if (!album) error(404, 'Album not found');

	// A chart-matched album carries its own Deezer id; a MusicBrainz-matched
	// one doesn't, so one is found by searching Deezer for its artist+title
	// instead. Either way, its live facts (fans, related artists, and
	// anything Deezer tracks that the one-time MusicBrainz import doesn't)
	// take over the equivalent MusicBrainz fields.
	const deezerAlbumId =
		album.deezerAlbumId ?? (await findDeezerAlbumId(album.artistName, album.title));
	const deezerSupplement = deezerAlbumId ? await fetchDeezerAlbumSupplement(deezerAlbumId) : null;

	// Similar artists only need the artist, not this particular edition - a
	// demo or bootleg that never made it to Deezer still has an artist Deezer
	// knows, so a missing album match is no reason to show none.
	const similarArtists = deezerSupplement?.similarArtists?.length
		? deezerSupplement.similarArtists
		: await fetchDeezerSimilarArtists(album.artistName);

	// What "inherit" resolves to for this album: the artist's profile, then
	// the library's, then the install default.
	const inherited = musicProfileService.resolveForArtist(album.artistId);

	return {
		back: await musicBackTarget(album.libraryId),
		album: {
			...album,
			deezerAlbumId: deezerAlbumId ? String(deezerAlbumId) : null,
			fans: deezerSupplement?.fans ?? null,
			similarArtists,
			labelName: deezerSupplement?.labelName ?? album.labelName,
			firstReleaseDate: deezerSupplement?.firstReleaseDate ?? album.firstReleaseDate,
			barcode: deezerSupplement?.barcode ?? album.barcode
		},
		location: describeMusicLocation('album', album.id),
		rootFolders: listMusicRootFolders(),
		qualityProfiles: musicProfileService.list().map((profile) => ({
			id: profile.id,
			name: profile.name,
			isDefault: profile.isDefault
		})),
		inheritedProfile: { id: inherited.id, name: inherited.name },
		// The album's related row: the rest of this artist's discography. Music
		// has no TMDB-style "similar" endpoint, and the artist's own catalogue is
		// the honest neighbour set. Shuffled so a prolific artist's catalogue
		// isn't the same 12 albums on every visit.
		moreFromArtist: shuffle(
			musicAlbumService
				.listAlbums({ artistId: album.artistId, hidden: hiddenLibrariesFor(locals.user) })
				.filter((entry) => entry.id !== album.id)
		).slice(0, 12),
		featured: deriveFeaturedArtists(
			album.tracks.map((track) => track.artistCredit),
			album.artistName
		)
	};
};
