import { and, count, eq, notInArray } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { albums, downloadQueue } from '#lib/server/db/schema.js';
import { hiddenLibrariesFor, isHidden } from '#lib/server/library/visibility.js';

/**
 * GET /api/music/downloads?albumId= | ?artistId=
 * How many downloads are still in flight for an album or an artist.
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const albumId = event.url.searchParams.get('albumId');
	const artistId = event.url.searchParams.get('artistId');
	if (!albumId && !artistId) {
		return Response.json({ error: 'albumId or artistId is required' }, { status: 400 });
	}

	const hidden = hiddenLibrariesFor(event.locals.user);
	if (albumId ? isHidden('album', albumId, hidden) : isHidden('artist', artistId!, hidden)) {
		return Response.json({ success: true, downloading: 0 });
	}

	const row = db
		.select({ count: count() })
		.from(downloadQueue)
		.innerJoin(albums, eq(albums.mediaItemId, downloadQueue.mediaItemId))
		.where(
			and(
				albumId ? eq(albums.id, albumId) : eq(albums.artistId, artistId!),
				notInArray(downloadQueue.status, ['imported', 'seeding-imported', 'removed', 'failed'])
			)
		)
		.get();

	return Response.json({ success: true, downloading: row?.count ?? 0 });
};
