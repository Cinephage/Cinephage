import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { createChildLogger } from '#lib/logging/index.js';
import { musicBrainz, MusicBrainzError } from '#lib/server/music/musicbrainz.js';
import { getCachedRelease, setCachedRelease } from '#lib/server/music/playlists/cache.js';

const logger = createChildLogger({ module: 'MusicAlbumsPrefetchApi', logDomain: 'system' });

/**
 * GET /api/music/albums/prefetch?releaseGroupMbid=...
 *
 * Warms the release cache POST /api/music/albums reads from, so a quick-add
 * that calls this the moment it resolves a match pays the MusicBrainz round
 * trip while the person is still looking at the root folder/quality profile
 * choice, instead of after they click Add. Best-effort: a miss or a
 * MusicBrainz hiccup here costs nothing, since the add itself still fetches
 * on its own if the cache is still empty by then.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const releaseGroupMbid = event.url.searchParams.get('releaseGroupMbid')?.trim();
	if (!releaseGroupMbid) {
		return Response.json({ error: 'releaseGroupMbid is required' }, { status: 400 });
	}

	if (getCachedRelease(releaseGroupMbid)?.value) {
		return Response.json({ success: true, cached: true });
	}

	try {
		const fetched = await musicBrainz.getReleaseGroupWithTracklist(releaseGroupMbid);
		setCachedRelease(releaseGroupMbid, fetched);
		return Response.json({ success: true, cached: false });
	} catch (err) {
		if (err instanceof MusicBrainzError) {
			logger.warn(
				{ err: err.message, status: err.status, retryable: err.retryable },
				'[MusicAlbumsPrefetch] MusicBrainz failed while warming the release cache'
			);
		}
		return Response.json({ success: false });
	}
};
