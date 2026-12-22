import { musicAlbumService } from './MusicAlbumService.js';
import { normalizeBarcode } from './track-matching.js';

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
}

/**
 * Stamp `inLibrary` on music rows so Discover's quick-add "+" doesn't keep
 * offering to add an album already added - the card's own added/exists state
 * only ever reset on navigation, with nothing server-side to replace it.
 * Artist rows have no quick-add at all (see MusicRowCard) so they pass
 * through unmarked.
 *
 * Mbid and Deezer id are exact-namespace matches, so most rows resolve on
 * one of those alone - but a Deezer row for an album already added through
 * MusicBrainz has neither (MusicBrainz is a different catalog; the library
 * row never got a Deezer id of its own), so a barcode match is the fallback:
 * the one identifier both providers independently agree on for the same
 * physical/digital release.
 */
export function markMusicRowsInLibrary<T extends MusicRowLike>(rows: T[]): T[] {
	const albumKeyOf = (row: MusicRowLike): number | null => {
		if (row.musicKind === 'artist') return null;
		const id = row.deezerAlbumId ?? row.deezerId;
		return typeof id === 'number' ? id : null;
	};
	const mbidOf = (row: MusicRowLike): string | null =>
		typeof row.mbid === 'string' ? row.mbid : null;
	const barcodeOf = (row: MusicRowLike): string | null =>
		typeof row.barcode === 'string' ? normalizeBarcode(row.barcode) : null;

	const mbids = [...new Set(rows.map(mbidOf).filter((mbid): mbid is string => !!mbid))];
	const deezerIds = [
		...new Set(
			rows
				.map(albumKeyOf)
				.filter((id): id is number => id !== null)
				.map(String)
		)
	];
	const barcodes = [...new Set(rows.map(barcodeOf).filter((b): b is string => !!b))];
	if (mbids.length === 0 && deezerIds.length === 0 && barcodes.length === 0) return rows;

	const presence = musicAlbumService.libraryAlbumPresence(mbids, deezerIds, barcodes);
	return rows.map((row) => {
		const mbid = mbidOf(row);
		const deezerId = albumKeyOf(row);
		const barcode = barcodeOf(row);
		const inLibrary =
			(!!mbid && presence.mbids.has(mbid)) ||
			(deezerId !== null && presence.deezerIds.has(String(deezerId))) ||
			(!!barcode && presence.barcodes.has(barcode));
		return inLibrary ? { ...row, inLibrary: true } : row;
	});
}
