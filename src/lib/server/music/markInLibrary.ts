import { requestedAlbums } from '#lib/server/requests/music-request-match.js';
import { matchStoredAlbum, storedAlbums } from './album-identity.js';
import type { HiddenLibraries } from '#lib/server/library/visibility.js';

/** The music-row fields `markMusicRowsInLibrary` needs - shared by Discover's
 *  typed shelf rows, its legacy grid rows, and the search overlay's rows,
 *  all of which carry these loosely enough that a plain interface fits all three. */
export interface MusicRowLike {
	mbid?: unknown;
	musicKind?: unknown;
	deezerAlbumId?: unknown;
	deezerId?: unknown;
	/** Deezer's UPC, when the row's provider carried one. */
	barcode?: unknown;
	title?: unknown;
	/** A song row's album, which is what a request names. */
	album_title?: unknown;
	/** The artist name on an album row. */
	subtitle?: unknown;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * Stamp `inLibrary` on music rows so Discover's quick-add "+" doesn't keep
 * offering to add an album already added. Artist rows have no quick-add at all
 * (see MusicRowCard) so they pass through unmarked. Albums still on their way
 * are stamped `requested` instead.
 */
export function markMusicRowsInLibrary<T extends MusicRowLike>(
	rows: T[],
	hidden?: HiddenLibraries
): T[] {
	if (rows.length === 0) return rows;
	const stored = storedAlbums(hidden);
	const requested = requestedAlbums();
	return rows.map((row) => {
		if (row.musicKind === 'artist') return row;
		const id = row.deezerAlbumId ?? row.deezerId;
		// A song row's title is the song's, so only an album row matches by name.
		const byName = row.musicKind !== 'song';
		const match = matchStoredAlbum(stored, {
			mbid: text(row.mbid),
			deezerId: typeof id === 'number' ? id : null,
			barcode: text(row.barcode),
			title: byName ? text(row.title) : null,
			artist: byName ? text(row.subtitle) : null
		});
		if (match) return { ...row, inLibrary: true };
		const pending = matchStoredAlbum(requested, {
			mbid: text(row.mbid),
			deezerId: typeof id === 'number' ? id : null,
			title: text(byName ? row.title : row.album_title),
			artist: text(row.subtitle)
		});
		return pending ? { ...row, requested: true } : row;
	});
}
