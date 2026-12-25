/**
 * Giving a library artist its MusicBrainz id.
 *
 * An artist added from Deezer arrives with a name only, and a name is not an
 * identity: MusicBrainz holds many namesakes. Every link here rests on the
 * albums the library already owns.
 */
import { eq, isNull, and } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists } from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { identityKey } from './album-identity.js';
import { allReleaseGroups } from './catalog-cache.js';
import { musicArtistService } from './MusicArtistService.js';
import { musicBrainz } from './musicbrainz.js';
import { cachedByKey, invalidatePageCache } from './pageCache.js';
import { normalizeBarcode } from './track-matching.js';

const logger = createChildLogger({ module: 'MusicArtistLink', logDomain: 'scans' });

/** More namesakes than this cannot all be checked, so none is trusted. */
const MAX_NAMESAKES = 5;
/** Enough barcodes to prove an artist without spending a minute on a big one. */
const MAX_BARCODES = 3;

function ownedAlbums(artistId: string) {
	return db
		.select({ mbid: albums.mbid, title: albums.title, barcode: albums.barcode })
		.from(albums)
		.where(eq(albums.artistId, artistId))
		.all();
}

function artistRow(artistId: string) {
	const row = db
		.select({ id: artists.id, name: artists.name, mbid: artists.mbid, state: artists.linkState })
		.from(artists)
		.where(eq(artists.id, artistId))
		.get();
	if (!row) throw new NotFoundError('Artist', artistId);
	return row;
}

const isTaken = (mbid: string) =>
	!!db.select({ id: artists.id }).from(artists).where(eq(artists.mbid, mbid)).get();

/** How many of the owned albums appear in a MusicBrainz artist's discography. */
async function countOwned(
	candidate: { mbid: string; name: string },
	owned: ReturnType<typeof ownedAlbums>
): Promise<number> {
	const found = await cachedByKey(`artist-titles:${candidate.mbid}`, async () => {
		const result = await allReleaseGroups(candidate);
		// Thrown rather than returned, so a shortfall is not remembered.
		if (!result.complete) throw new Error('MusicBrainz did not return the discography');
		return result.releaseGroups.map((group) => ({
			mbid: group.mbid,
			title: identityKey(group.title)
		}));
	});
	const mbids = new Set(found.map((group) => group.mbid));
	const titles = new Set(found.map((group) => group.title));
	return owned.filter(
		(album) => (album.mbid && mbids.has(album.mbid)) || titles.has(identityKey(album.title))
	).length;
}

/** The artist MusicBrainz id the owned albums prove, or null. */
async function provenMbid(name: string, owned: ReturnType<typeof ownedAlbums>) {
	const key = identityKey(name);

	// 1. An album that already has its id names its artist.
	const linked = owned.find((album) => album.mbid);
	if (linked?.mbid) {
		const group = await musicBrainz.getReleaseGroup(linked.mbid);
		if (identityKey(group.artist.name) === key) return group.artist.mbid;
	}

	// 2. A barcode is one physical release, so its credit is this artist.
	const barcodes = owned
		.flatMap((album) => normalizeBarcode(album.barcode) ?? [])
		.slice(0, MAX_BARCODES);
	for (const barcode of barcodes) {
		const credited = await musicBrainz.findArtistsByBarcode(barcode);
		const match = credited.find((artist) => identityKey(artist.name) === key);
		if (match) return match.mbid;
	}

	// 3. Exactly one artist of this name has any of these albums.
	const namesakes = (await musicBrainz.searchArtists(name, 25)).filter(
		(artist) => identityKey(artist.name) === key
	);
	if (namesakes.length > MAX_NAMESAKES) return null;
	const matching: string[] = [];
	for (const artist of namesakes) {
		if ((await countOwned(artist, owned)) > 0) matching.push(artist.mbid);
	}
	return matching.length === 1 ? matching[0] : null;
}

async function applyLink(artistId: string, mbid: string): Promise<void> {
	await musicArtistService.rematchArtist(artistId, mbid);
	db.update(artists).set({ linkState: null }).where(eq(artists.id, artistId)).run();
	invalidatePageCache();
}

/** Link an artist if the library proves who they are. Errors leave it untried. */
export async function autoLinkArtist(artistId: string): Promise<boolean> {
	const artist = artistRow(artistId);
	if (artist.mbid || artist.state === 'declined') return false;
	const owned = ownedAlbums(artistId);
	if (owned.length === 0) return false;

	const mbid = await provenMbid(artist.name, owned);
	// A taken id means the library holds this artist twice; that is not ours to merge.
	if (!mbid || isTaken(mbid)) {
		db.update(artists).set({ linkState: 'unmatched' }).where(eq(artists.id, artistId)).run();
		return false;
	}
	await applyLink(artistId, mbid);
	logger.info({ artistId, mbid }, '[MusicArtist] linked to MusicBrainz');
	return true;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * After an add: link the album's artist in the background. One at a time, so a
 * bulk add does not fill the MusicBrainz queue ahead of the reader.
 */
export function queueArtistLink(albumId: string): void {
	queue = queue
		.then(async () => {
			const album = db
				.select({ artistId: albums.artistId })
				.from(albums)
				.where(eq(albums.id, albumId))
				.get();
			if (album) await autoLinkArtist(album.artistId);
		})
		.catch((error) =>
			logger.warn(
				{ albumId, err: error instanceof Error ? error.message : String(error) },
				'[MusicArtist] automatic link failed'
			)
		);
}

/** Artists never tried, for the scheduled catalog pass. */
export function untriedArtistIds(): string[] {
	return db
		.select({ id: artists.id })
		.from(artists)
		.where(and(isNull(artists.mbid), isNull(artists.linkState)))
		.all()
		.map((row) => row.id);
}

/** MusicBrainz artists to choose from, each with how much of the library it explains. */
export async function linkCandidates(artistId: string, query: string) {
	const owned = ownedAlbums(artistId);
	const found = await musicBrainz.searchArtists(query, 5);
	const candidates = [];
	for (const artist of found) {
		candidates.push({
			...artist,
			owned: await countOwned(artist, owned).catch(() => null),
			ownedTotal: owned.length,
			taken: isTaken(artist.mbid)
		});
	}
	return candidates;
}

/** A link chosen by hand, refused unless at least one owned album backs it. */
export async function linkArtist(artistId: string, mbid: string): Promise<void> {
	artistRow(artistId);
	const { name } = await musicBrainz.getArtist(mbid);
	if ((await countOwned({ mbid, name }, ownedAlbums(artistId))) === 0) {
		throw new ValidationError(`None of your albums are listed under ${name}`);
	}
	await applyLink(artistId, mbid);
}

export function unlinkArtist(artistId: string): void {
	artistRow(artistId);
	db.update(artists)
		.set({ mbid: null, linkState: 'declined' })
		.where(eq(artists.id, artistId))
		.run();
	invalidatePageCache();
}
