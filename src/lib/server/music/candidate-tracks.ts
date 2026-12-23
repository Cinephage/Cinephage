/** The tracklist of an album a file might be matched to, added or not. */
import { asc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { tracks } from '#lib/server/db/schema.js';
import { musicBrainz } from './musicbrainz.js';
import { catalogAlbum } from './deezerCatalogAlbum.js';

export interface CandidateTrack {
	discNumber: number;
	trackNumber: number;
	title: string;
}

export async function listCandidateTracks(ref: {
	albumId?: string | null;
	deezerAlbumId?: string | null;
	releaseGroupMbid?: string | null;
}): Promise<CandidateTrack[]> {
	let found: Array<{ discNumber: number | null; trackNumber: number | null; title: string }> = [];
	if (ref.albumId) {
		found = db
			.select()
			.from(tracks)
			.where(eq(tracks.albumId, ref.albumId))
			.orderBy(asc(tracks.position))
			.all();
	} else if (ref.deezerAlbumId) {
		found = (await catalogAlbum(ref.deezerAlbumId)).tracks;
	} else if (ref.releaseGroupMbid) {
		found = (await musicBrainz.getReleaseGroupWithTracklist(ref.releaseGroupMbid)).release.tracks;
	}
	// A track is picked by its disc and number, so one without a number cannot be.
	return found.flatMap(({ discNumber, trackNumber, title }) =>
		trackNumber === null ? [] : [{ discNumber: discNumber ?? 1, trackNumber, title }]
	);
}
