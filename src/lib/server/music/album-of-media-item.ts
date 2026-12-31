import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums } from '#lib/server/db/schema.js';

/**
 * The album behind a queue row's media item, or undefined for a movie or series
 * row. A blocklist entry has to name it: the album search and grab only look at
 * entries of their own album.
 */
export function albumIdOfMediaItem(mediaItemId: string | null | undefined): string | undefined {
	if (!mediaItemId) return undefined;
	return db.select({ id: albums.id }).from(albums).where(eq(albums.mediaItemId, mediaItemId)).get()
		?.id;
}
