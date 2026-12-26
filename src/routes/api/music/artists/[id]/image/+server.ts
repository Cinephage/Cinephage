import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { musicArtistService } from '#lib/server/music/MusicArtistService.js';
import { musicAlbumService } from '#lib/server/music/MusicAlbumService.js';
import { fetchDeezerArtistSupplement } from '#lib/server/music/detail.js';
import { fetchArtistBio } from '#lib/server/music/artist-bio.js';
import { getArtistImage } from '#lib/server/music/artist-image-cache.js';
import { withBase } from '#lib/paths.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

/**
 * GET /api/music/artists/[id]/image
 *
 * Deezer's own artist picture first, then a MusicBrainz-linked Wikipedia
 * photo - both fetched once and cached locally (see artist-image-cache.ts),
 * never served as a hotlink to either provider. Tiles that only ever render
 * one `<img src>` (the library grid/list, unlike the hero's own two-prop
 * fallback chain) get the same chain's last link folded in here: no photo
 * found redirects to the first album's cover instead of 404ing.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const artist = musicArtistService.getArtist(event.params.id);
	if (!artist) return new Response('Artist not found', { status: 404 });

	const [supplement, bio] = await Promise.all([
		fetchDeezerArtistSupplement(artist.name),
		artist.mbid ? fetchArtistBio(artist.mbid) : Promise.resolve(null)
	]);

	const image = await getArtistImage(artist.id, [supplement.imageUrl, bio?.imageUrl]);
	if (image) {
		return new Response(image.body, {
			headers: {
				'content-type': image.contentType,
				'cache-control': 'public, max-age=86400'
			}
		});
	}

	const coverAlbumId = musicAlbumService.firstAlbumWithCover(
		artist.id,
		hiddenLibrariesFor(event.locals.user)
	);
	if (coverAlbumId) {
		redirect(302, withBase(`/api/music/albums/${coverAlbumId}/cover`));
	}

	return new Response('No image for this artist', { status: 404 });
};
