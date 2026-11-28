/**
 * Linking a media server's audio item to the library track behind it.
 *
 * The media server knows a track by its own item id and reports only four facts
 * about it: title, album artist, album title and duration. The library knows the
 * same recording as a `tracks` row. Nothing joined the two, so a play count
 * arriving from the server could never reach the library - and without that join
 * no surface can answer "what do I actually listen to?".
 *
 * The join is deliberately conservative. A key that resolves to more than one
 * track is a miss, never a guess: two songs on one album can share a title, and a
 * wrong link hands one track's plays to another, which is worse than a gap the
 * next sync can still fill.
 */

import { artistMatches, coreTitle, normalizeForMatch } from './track-matching.js';

/** A track as the media server describes it (seconds, no ids of ours). */
export interface ServerAudioRef {
	serverItemId: string;
	title: string;
	artistName: string | null;
	albumName: string | null;
	duration: number | null;
}

/** A track as the library holds it, with the album/artist it was filed under. */
export interface LibraryTrackRef {
	id: string;
	title: string;
	albumTitle: string;
	artistName: string;
	duration: number | null;
}

export interface TrackLink {
	serverItemId: string;
	trackId: string;
	/** Which key resolved it - kept so a wrong link is diagnosable. */
	matchedBy: 'album' | 'title';
}

/**
 * How far a server duration may sit from the library duration and still be the
 * same recording. A local file is exact; a streamed shortcut's duration comes
 * from the plugin's hint and from the provider's encode, which drift by up to a
 * couple of seconds. Anything wider lets a radio edit pass for the album cut.
 */
const MAX_DURATION_DRIFT_SECONDS = 5;

function strictKey(parts: { artist: string | null; album: string | null; title: string }): string {
	return [
		normalizeForMatch(parts.artist ?? ''),
		coreTitle(parts.album ?? ''),
		coreTitle(parts.title)
	].join('|');
}

function looseKey(parts: { artist: string | null; title: string }): string {
	return [normalizeForMatch(parts.artist ?? ''), coreTitle(parts.title)].join('|');
}

/** The server and the library spell the album field differently; one key shape. */
function serverKeyParts(ref: ServerAudioRef) {
	return { artist: ref.artistName, album: ref.albumName, title: ref.title };
}

function libraryKeyParts(track: LibraryTrackRef) {
	return { artist: track.artistName, album: track.albumTitle, title: track.title };
}

function durationAgrees(a: number | null, b: number | null): boolean {
	if (a == null || b == null) return true;
	return Math.abs(a - b) <= MAX_DURATION_DRIFT_SECONDS;
}

/**
 * Resolve one server item against the candidates sharing its key.
 *
 * One candidate is the answer. Several are only answerable by duration, and only
 * when exactly one agrees - otherwise the item stays unlinked.
 */
function pick(candidates: LibraryTrackRef[], duration: number | null): LibraryTrackRef | null {
	if (candidates.length === 0) return null;
	if (candidates.length === 1) {
		return durationAgrees(duration, candidates[0].duration) ? candidates[0] : null;
	}
	const agreeing = candidates.filter((candidate) => durationAgrees(duration, candidate.duration));
	return agreeing.length === 1 ? agreeing[0] : null;
}

/**
 * Link a server's audio items to library tracks.
 *
 * Pass 1 keys on artist + album + title. Pass 2 (same artist, same title) catches
 * the common case where the server's album name differs from ours - a compilation
 * name, a "(Deluxe)" suffix the tags never had - and only runs when the title is
 * unique for that artist in the library.
 */
export function linkServerTracks(refs: ServerAudioRef[], library: LibraryTrackRef[]): TrackLink[] {
	const byAlbum = new Map<string, LibraryTrackRef[]>();
	const byTitle = new Map<string, LibraryTrackRef[]>();

	for (const track of library) {
		const strict = strictKey(libraryKeyParts(track));
		const strictBucket = byAlbum.get(strict);
		if (strictBucket) strictBucket.push(track);
		else byAlbum.set(strict, [track]);

		const loose = looseKey(libraryKeyParts(track));
		const looseBucket = byTitle.get(loose);
		if (looseBucket) looseBucket.push(track);
		else byTitle.set(loose, [track]);
	}

	const links: TrackLink[] = [];
	for (const ref of refs) {
		const viaAlbum = pick(byAlbum.get(strictKey(serverKeyParts(ref))) ?? [], ref.duration);
		if (viaAlbum) {
			links.push({ serverItemId: ref.serverItemId, trackId: viaAlbum.id, matchedBy: 'album' });
			continue;
		}

		const titled = byTitle.get(looseKey(serverKeyParts(ref))) ?? [];
		// The loose key already pins the artist; a second artist check keeps a
		// credited "feat." spelling from crossing over.
		const candidates = titled.filter((candidate) =>
			artistMatches([ref.artistName ?? ''], candidate.artistName)
		);
		const viaTitle = pick(candidates, ref.duration);
		if (viaTitle) {
			links.push({ serverItemId: ref.serverItemId, trackId: viaTitle.id, matchedBy: 'title' });
		}
	}

	return links;
}
