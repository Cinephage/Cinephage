import type { PageServerLoad } from './$types';
import { loadArtistPage } from '#lib/server/music/detail.js';
import { artistLibraryFacts } from '#lib/server/music/library-overlay.js';
import { hiddenLibrariesFor } from '#lib/server/library/visibility.js';

/**
 * `/discover/music/artist/<id>` - an MBID, or `deezer-artist-<id>` from a chart
 * or search tile. Same provider dispatch as the album page.
 */
export const load: PageServerLoad = async ({ locals, params }) => {
	const hidden = hiddenLibrariesFor(locals.user);
	const page = await loadArtistPage(params.mbid, hidden);
	return {
		...page,
		library: page.libraryArtistId ? artistLibraryFacts(page.libraryArtistId, hidden) : null
	};
};
