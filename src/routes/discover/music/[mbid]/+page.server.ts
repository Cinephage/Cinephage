import type { PageServerLoad } from './$types';
import { matchStoredAlbum } from '#lib/server/music/album-identity.js';
import { loadAlbumPage } from '#lib/server/music/detail.js';
import { requestedAlbums } from '#lib/server/requests/music-request-match.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

/**
 * `/discover/music/<id>` - an MBID, or `deezer-album-<id>` from a browse tile.
 * The loader answers from whichever provider the id names, so a click never
 * waits on the rate-gated one just to render.
 */
export const load: PageServerLoad = async ({ params, locals }) => {
	const album = await loadAlbumPage(params.mbid, hiddenLibrariesFor(locals.user));
	// Adding is an admin action; everyone else requests.
	const isAdmin = locals.user?.role === 'admin';
	const { mbid, deezerId, title, artist, primaryType } = album.group;
	// By name too: a Deezer page has no MBID of its own.
	const request = matchStoredAlbum(requestedAlbums(), {
		mbid,
		deezerId,
		title,
		artist: artist.name,
		primaryType
	});
	return {
		...album,
		isAdmin,
		requestMbid: request?.mbid ?? null,
		requestDeezerAlbumId: request?.deezerId ?? null,
		pendingRequestId: isAdmin && request?.status === 'pending' ? request.id : null
	};
};
