/**
 * "Is this release already in the library?", answered one way for every caller.
 *
 * Discover shows the same album from Deezer and from MusicBrainz, and the two
 * share no id. If each page compared its own way, one would offer to add what
 * the other says is there, and the library would end up with it twice.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, mediaItems } from '#lib/server/db/schema.js';
import { normalizeBarcode, normalizeForMatch } from './track-matching.js';
import {
	NOTHING_HIDDEN,
	visibleAlbum,
	visibleArtist,
	type HiddenLibraries
} from '#lib/server/library/visibility.js';

/**
 * A title or artist name with the providers' typography removed: quote style,
 * "&" against "and", brackets and punctuation. Edition wording stays, so a
 * deluxe edition is not mistaken for the album it extends.
 */
export function identityKey(text: string): string {
	const plain = text.replace(/['’‘`´]/g, '').replace(/&/g, ' and ');
	// Titles with no latin letters or digits normalize to nothing.
	return normalizeForMatch(plain) || text.trim().toLowerCase();
}

export interface AlbumRef {
	mbid?: string | null;
	deezerId?: number | string | null;
	barcode?: string | null;
	title?: string | null;
	artist?: string | null;
	primaryType?: string | null;
}

export interface StoredAlbum {
	id: string;
	mbid: string | null;
	deezerId: string | null;
	barcode: string | null;
	title: string;
	artist: string;
	primaryType: string | null;
	hasFile: boolean | null;
}

/** A title track's single shares its album's name and is not that album. */
export function sameReleaseKind(a?: string | null, b?: string | null): boolean {
	return !a || !b || (a.toLowerCase() === 'single') === (b.toLowerCase() === 'single');
}

const storedKeys = new WeakMap<StoredAlbum, { title: string; artist: string }>();

function keysOf(row: StoredAlbum) {
	let keys = storedKeys.get(row);
	if (!keys) {
		keys = { title: identityKey(row.title), artist: identityKey(row.artist) };
		storedKeys.set(row, keys);
	}
	return keys;
}

/** Ids first, then the barcode, then artist and title. */
export function matchStoredAlbum<T extends StoredAlbum>(rows: T[], ref: AlbumRef): T | null {
	const barcode = normalizeBarcode(ref.barcode);
	const deezerId = ref.deezerId ? String(ref.deezerId) : null;
	const exact =
		(ref.mbid && rows.find((row) => row.mbid === ref.mbid)) ||
		(deezerId && rows.find((row) => row.deezerId === deezerId)) ||
		(barcode && rows.find((row) => normalizeBarcode(row.barcode) === barcode));
	if (exact) return exact;

	if (!ref.title?.trim() || !ref.artist?.trim()) return null;
	const title = identityKey(ref.title);
	const artist = identityKey(ref.artist);
	return (
		rows.find(
			(row) =>
				keysOf(row).title === title &&
				keysOf(row).artist === artist &&
				// Two MusicBrainz ids that differ are two releases, whatever the names.
				!(ref.mbid && row.mbid) &&
				sameReleaseKind(ref.primaryType, row.primaryType)
		) ?? null
	);
}

/**
 * Every stored album, read once per page so each tile can be checked against it.
 * Without the ones in `hidden` libraries, which read as not there.
 */
export function storedAlbums(hidden: HiddenLibraries = NOTHING_HIDDEN): StoredAlbum[] {
	return db
		.select({
			id: albums.id,
			mbid: albums.mbid,
			providerRefs: mediaItems.providerRefs,
			barcode: albums.barcode,
			title: albums.title,
			artist: artists.name,
			primaryType: albums.primaryType,
			hasFile: albums.hasFile
		})
		.from(albums)
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.leftJoin(mediaItems, eq(albums.mediaItemId, mediaItems.id))
		.where(visibleAlbum(hidden))
		.all()
		.map(({ providerRefs, ...row }) => ({
			...row,
			deezerId: providerRefs?.deezer ? String(providerRefs.deezer) : null
		}));
}

/** The stored artist by MusicBrainz id, else by name. */
export function findStoredArtist(
	name: string,
	mbid?: string | null,
	hidden: HiddenLibraries = NOTHING_HIDDEN
): { id: string; mbid: string | null; libraryId: string | null } | null {
	const rows = db
		.select({
			id: artists.id,
			mbid: artists.mbid,
			name: artists.name,
			libraryId: artists.libraryId
		})
		.from(artists)
		.where(visibleArtist(hidden))
		.all();
	const key = identityKey(name);
	return (
		(mbid ? rows.find((row) => row.mbid === mbid) : undefined) ??
		// A namesake with its own MusicBrainz id is somebody else.
		rows.find((row) => key && identityKey(row.name) === key && !(mbid && row.mbid)) ??
		null
	);
}
