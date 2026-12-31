/**
 * Apply picks from the personal list for real: add the album (or just the one
 * wanted track) to the library, then run the acquisition path built for that
 * scope and report what actually happened.
 *
 * This is the proof-of-concept's "so what would happen": an album pick goes
 * through the normal album auto-search (a release from the indexers, else the
 * streamer); a song pick adds the release with only that track wanted and
 * searches the track, so a single-file source can serve just the song.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { addAlbumFromReleaseGroup } from './add-album.js';
import { autoSearchAlbum } from './MusicAutoSearch.js';
import { musicSearchService } from './MusicSearchService.js';
import { musicGrabService } from './MusicGrabService.js';
import { resolveMusicLibraryTarget } from './addAlbum.js';
import { coreTitle } from './track-matching.js';

/** One click adds at most this many picks. */
export const MAX_PERSONAL_PICKS = 4;

export interface PersonalPick {
	kind: 'song' | 'album';
	releaseGroupMbid: string;
	title: string;
	artistName: string;
	/** Song picks only: the track title to want inside the release. */
	trackTitle?: string | null;
}

export type PersonalAcquisition = 'stream' | 'download' | 'none';

export interface PersonalPickOutcome {
	kind: 'song' | 'album';
	title: string;
	artistName: string;
	releaseGroupMbid: string;
	/** True when this run created the library album. */
	added: boolean;
	albumId: string | null;
	trackId: string | null;
	acquisition: PersonalAcquisition;
	/** The release that was taken, when one was. */
	release: string | null;
	error: string | null;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function albumArtistName(albumId: string): { title: string; artistName: string } | null {
	const row = db
		.select({ title: albums.title, artistName: artists.name })
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(albums.id, albumId))
		.get();
	return row ?? null;
}

async function applyAlbum(pick: PersonalPick, rootFolderId: string): Promise<PersonalPickOutcome> {
	const base = {
		kind: pick.kind,
		title: pick.title,
		artistName: pick.artistName,
		releaseGroupMbid: pick.releaseGroupMbid,
		trackId: null
	} satisfies Partial<PersonalPickOutcome>;
	try {
		const { albumId, created } = await addAlbumFromReleaseGroup({
			mbid: pick.releaseGroupMbid,
			rootFolderId,
			monitored: true,
			qualityProfileId: null,
			search: false
		});
		if (!created) {
			return {
				...base,
				added: false,
				albumId,
				acquisition: 'none',
				release: null,
				error: 'Already in the library'
			};
		}
		const info = albumArtistName(albumId) ?? { title: pick.title, artistName: pick.artistName };
		const result = await autoSearchAlbum({
			id: albumId,
			title: info.title,
			artistName: info.artistName
		});
		if (!result.grabbed) {
			return {
				...base,
				added: true,
				albumId,
				acquisition: 'none',
				release: null,
				error: result.error ?? 'No release found'
			};
		}
		const fresh = db
			.select({ streamSource: albums.streamSource })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		return {
			...base,
			added: true,
			albumId,
			acquisition: fresh?.streamSource ? 'stream' : 'download',
			release: result.release ?? null,
			error: null
		};
	} catch (error) {
		return {
			...base,
			added: false,
			albumId: null,
			acquisition: 'none',
			release: null,
			error: errorMessage(error)
		};
	}
}

async function applySong(pick: PersonalPick, rootFolderId: string): Promise<PersonalPickOutcome> {
	const base = {
		kind: pick.kind,
		title: pick.title,
		artistName: pick.artistName,
		releaseGroupMbid: pick.releaseGroupMbid
	} satisfies Partial<PersonalPickOutcome>;
	const wantedTitle = pick.trackTitle ?? pick.title;
	try {
		const { albumId, created } = await addAlbumFromReleaseGroup({
			mbid: pick.releaseGroupMbid,
			rootFolderId,
			monitored: true,
			qualityProfileId: null,
			onlyTracks: [wantedTitle],
			search: false
		});
		if (!created) {
			return {
				...base,
				added: false,
				albumId,
				trackId: null,
				acquisition: 'none',
				release: null,
				error: 'Already in the library'
			};
		}
		const rows = db
			.select({ id: tracks.id, title: tracks.title, monitored: tracks.monitored })
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.all();
		const wanted = coreTitle(wantedTitle);
		const track =
			rows.find((row) => coreTitle(row.title) === wanted) ?? rows.find((row) => row.monitored);
		if (!track) {
			return {
				...base,
				added: true,
				albumId,
				trackId: null,
				acquisition: 'none',
				release: null,
				error: 'The wanted track was not found on the release'
			};
		}
		const search = await musicSearchService.searchForTrack(track.id, { soulseek: true });
		const candidate = search.candidates.find(
			(entry) => entry.accepted !== false && Boolean(entry.guid)
		);
		if (!candidate) {
			return {
				...base,
				added: true,
				albumId,
				trackId: track.id,
				acquisition: 'none',
				release: null,
				error: 'No release found for the track'
			};
		}
		const grab = await musicGrabService.grabAlbum(albumId, {
			trackId: track.id,
			candidate,
			isAutomatic: true
		});
		return {
			...base,
			added: true,
			albumId,
			trackId: track.id,
			acquisition: candidate.protocol === 'streaming' ? 'stream' : 'download',
			release: grab.title ?? candidate.title,
			error: null
		};
	} catch (error) {
		return {
			...base,
			added: false,
			albumId: null,
			trackId: null,
			acquisition: 'none',
			release: null,
			error: errorMessage(error)
		};
	}
}

/** Run the picks in order. Never throws for a failed pick; each result says why. */
export async function applyPersonalPicks(picks: PersonalPick[]): Promise<PersonalPickOutcome[]> {
	const target = await resolveMusicLibraryTarget(null, null);
	if (!target.rootFolderId) {
		return picks.map((pick) => ({
			kind: pick.kind,
			title: pick.title,
			artistName: pick.artistName,
			releaseGroupMbid: pick.releaseGroupMbid,
			added: false,
			albumId: null,
			trackId: null,
			acquisition: 'none',
			release: null,
			error: 'No music root folder is configured'
		}));
	}
	const outcomes: PersonalPickOutcome[] = [];
	for (const pick of picks.slice(0, MAX_PERSONAL_PICKS)) {
		outcomes.push(
			pick.kind === 'song'
				? await applySong(pick, target.rootFolderId)
				: await applyAlbum(pick, target.rootFolderId)
		);
	}
	return outcomes;
}
