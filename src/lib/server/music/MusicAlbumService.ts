import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { findStoredArtist, matchStoredAlbum, storedAlbums } from './album-identity.js';
import type { CatalogAlbumResult } from './deezerCatalogAlbum.js';
import { coreTitle } from './track-matching.js';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	downloadQueue,
	libraries,
	mediaItems,
	trackFiles,
	tracks
} from '#lib/server/db/schema.js';
import { createChildLogger } from '#lib/logging/index.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { musicProfileService } from './MusicProfileService.js';
import { STREAM_MISS_RETRY_MS } from './playback/resolver.js';
import {
	albumFilter,
	albumOrder,
	albumPartiallyMonitoredSql,
	effectiveProfileSql,
	musicLibraryJoin,
	pageLimit,
	pageOffset,
	type AlbumListSort,
	type MusicLibraryFilter
} from './library-query.js';
import { cancelQueuedDownloads } from '#lib/server/library/library-removal.js';
import { musicBrainz, pickPrimaryRelease } from './musicbrainz.js';
import type { MusicArtistRef, MusicRelease, MusicReleaseGroup, MusicTrack } from './types.js';
import {
	NOTHING_HIDDEN,
	visibleAlbum,
	type HiddenLibraries
} from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'MusicAlbumService', logDomain: 'system' });

export const DEFAULT_ARTIST_PRIMARY_TYPES = ['Album', 'EP'];
export const DEFAULT_EXCLUDED_SECONDARY_TYPES = [
	'Compilation',
	'Live',
	'Remix',
	'DJ-mix',
	'Interview',
	'Audiobook',
	'Spokenword',
	'Field recording'
];

/**
 * An album the catalog can describe in full and MusicBrainz cannot describe at
 * all: no release group, so no mbid, and a tracklist that exists only upstream.
 */
export interface AddCatalogAlbumInput {
	album: {
		/** The catalog's album id; kept as this album's only external reference. */
		sourceId: string;
		title: string;
		releaseDate?: string | null;
		year?: number | null;
		primaryType?: string | null;
		barcode?: string | null;
	};
	artist: { name: string; mbid?: string | null };
	tracks: Array<{
		title: string;
		duration?: number | null;
		discNumber?: number | null;
		trackNumber?: number | null;
	}>;
	libraryId?: string | null;
	rootFolderId?: string | null;
	monitored?: boolean;
	coverPath?: string | null;
	qualityProfileId?: string | null;
	/** Track titles to want, when it is not the whole album. */
	onlyTracks?: string[];
}

export interface AddAlbumInput {
	/** The work: one row per release group. */
	releaseGroup: MusicReleaseGroup;
	/** The chosen edition, with its tracklist. */
	release: MusicRelease;
	libraryId?: string | null;
	rootFolderId?: string | null;
	monitored?: boolean;
	coverPath?: string | null;
	/** The album's own ladder; null/omitted inherits the artist, then the library. */
	qualityProfileId?: string | null;
	/**
	 * Track titles to want, when it is not the whole album.
	 *
	 * A playlist import brings the album for the songs on the list; everything
	 * else is written unmonitored so the tracklist is complete but the want is
	 * honest. Omitted means every track.
	 */
	onlyTracks?: string[];
}

/** One row of the music library list: enough for a card, no tracklist. */
export interface AlbumSummary {
	/** False locks monitoring below the artist: nothing under it is searched. */
	artistMonitored?: boolean | null;
	partiallyMonitored?: boolean;
	id: string;
	title: string;
	artistId: string;
	artistName: string;
	/** The artist's MusicBrainz id - links every album surface to the artist page. */
	artistMbid: string | null;
	year: number | null;
	trackCount: number | null;
	/** Total runtime in seconds, summed across the tracklist. */
	duration: number | null;
	hasFile: boolean | null;
	/** Non-null when the album is served by a stream, not files. */
	streamSource: string | null;
	monitored: boolean | null;
	coverPath: string | null;
	/** MusicBrainz release-group genres, cached with the metadata. */
	genres: string[] | null;
	path: string | null;
	/** Library this album belongs to; null for an add that resolved no library. */
	libraryId: string | null;
	/** The album's own profile, null when it inherits the artist/library/default. */
	qualityProfileId: string | null;
	/** Sum of its files' bytes, 0 when nothing is on disk. */
	sizeBytes: number;
	/** True when the cover can be served: a local file, or a MusicBrainz edition to proxy. */
	hasCover: boolean;
}

/** A list row also knows the profile a grab would inherit, so the filter is
 *  exact, and how many of its tracks actually have a file - the way a series
 *  row knows its episode file count. `hasFile` alone only means "a folder was
 *  imported", not "every track matched". */
export interface AlbumListRow extends AlbumSummary {
	effectiveProfileId: string;
	fileTrackCount: number;
}

/** One page of the album list plus the unfiltered-by-window total. */
export interface AlbumPage {
	rows: AlbumListRow[];
	total: number;
}

export interface AlbumPageOptions extends MusicLibraryFilter {
	sort?: AlbumListSort;
	offset?: number;
	limit?: number;
}

/** One audio file on disk, as the album page's Files block lists it. */
export interface AlbumFile {
	id: string;
	trackId: string | null;
	trackTitle: string | null;
	relativePath: string;
	sizeBytes: number | null;
	format: string | null;
	bitrateKbps: number | null;
	bitDepth: number | null;
	sampleRateHz: number | null;
	duration: number | null;
}

export interface AlbumMetadataUpdate {
	title?: string;
	year?: number | null;
	primaryType?: string | null;
	labelName?: string | null;
	catalogNumber?: string | null;
	barcode?: string | null;
	country?: string | null;
}

export interface AlbumDetail extends AlbumSummary {
	releaseMbid: string | null;
	mbid: string | null;
	/** Set when the album also has a Deezer edition, for a second source link. */
	deezerAlbumId: string | null;
	/** MusicBrainz first-release date (YYYY-MM-DD, or a partial prefix of it). */
	firstReleaseDate: string | null;
	/** Non-null when the album is served by a streaming source, not files. */
	streamSource: string | null;
	/** The album's actual audio files, the way a movie page lists its files. */
	files: AlbumFile[];
	/** Chosen music quality profile; null means the built-in default. */
	qualityProfileId: string | null;
	primaryType: string | null;
	secondaryTypes: string[] | null;
	status: string | null;
	labelName: string | null;
	catalogNumber: string | null;
	barcode: string | null;
	country: string | null;
	mediaCount: number | null;
	duration: number | null;
	added: string | null;
	tracks: Array<{
		id: string;
		title: string;
		artistCredit: string | null;
		discNumber: number | null;
		trackNumber: number | null;
		position: number | null;
		duration: number | null;
		hasFile: boolean | null;
		monitored: boolean | null;
		/** The album's stream source, so a track knows its shortcut is the artefact. */
		streamSource: string | null;
		/**
		 * Stream-backed, and the provider could not match it inside the retry
		 * window. This is the album page's "unavailable" badge; without it a track
		 * that cannot play looks exactly like one nobody has tried yet.
		 */
		streamUnavailable: boolean;
		/** Null when the track has no file of its own (missing, or stream-backed). */
		file: AlbumTrackFile | null;
	}>;
}

/** The track's own file, the way an episode row reads its file record. */
export interface AlbumTrackFile {
	id: string;
	relativePath: string;
	sizeBytes: number | null;
	format: string | null;
	bitrateKbps: number | null;
	bitDepth: number | null;
	sampleRateHz: number | null;
}

export interface AddArtistPolicy {
	/** Release-group primary types to take. Default: Album + EP. */
	primaryTypes?: string[];
	/** Secondary types to skip. Default: Compilation, Live, Remix, DJ-mix, Interview, Audiobook, Spokenword. */
	excludeSecondaryTypes?: string[];
	monitored?: boolean;
	libraryId?: string | null;
	rootFolderId?: string | null;
	/** The artist row's ladder; every album added by this run inherits it. */
	qualityProfileId?: string | null;
}

export interface AddAlbumResult {
	albumId: string;
	mediaItemId: string;
	/** false when the album already existed and nothing was written. */
	created: boolean;
}

/**
 * Album-level writes. The album is the subject for acquisition, monitoring and
 * the list view, so it is also the unit that gets a `media_items` identity row
 * (that is what cross-cutting tables reach an album through).
 */
export class MusicAlbumService {
	/**
	 * Insert the artist the release group names, or reuse the row already holding
	 * that MusicBrainz id. Artists are only created as a side effect of adding an
	 * album - there is no standalone artist import yet.
	 */
	private ensureArtist(artist: MusicArtistRef, libraryId?: string | null): string {
		const existing = db
			.select({ id: artists.id, libraryId: artists.libraryId })
			.from(artists)
			.where(eq(artists.mbid, artist.mbid))
			.get();
		if (existing) {
			// Give an unhomed artist a library, but never move one that already
			// has a home: adding one album is not a statement about the artist.
			if (libraryId && !existing.libraryId) {
				db.update(artists).set({ libraryId }).where(eq(artists.id, existing.id)).run();
			}
			return existing.id;
		}

		const byName = findStoredArtist(artist.name, artist.mbid);
		if (byName) {
			db.update(artists)
				.set({ mbid: artist.mbid, libraryId: byName.libraryId ?? libraryId ?? null })
				.where(eq(artists.id, byName.id))
				.run();
			return byName.id;
		}

		const id = randomUUID();
		db.insert(artists)
			.values({
				id,
				mbid: artist.mbid,
				name: artist.name,
				sortName: artist.sortName ?? null,
				libraryId: libraryId ?? null
			})
			.run();
		return id;
	}

	/**
	 * Add an album from a search result: one `media_items` row, one `albums` row,
	 * and the release's tracklist. Idempotent on `(release-group mbid, artist)`, so
	 * adding the same album twice returns the existing row instead of duplicating.
	 */
	addAlbum(input: AddAlbumInput): AddAlbumResult {
		const { releaseGroup, release } = input;

		const result = db.transaction((tx) => {
			const artistId = this.ensureArtist(releaseGroup.artist, input.libraryId);

			let existing = tx
				.select({ id: albums.id, mediaItemId: albums.mediaItemId })
				.from(albums)
				.where(and(eq(albums.mbid, releaseGroup.mbid), eq(albums.artistId, artistId)))
				.get();
			if (!existing) {
				// Added from Deezer earlier: the same row, which now learns its MusicBrainz id.
				const match = matchStoredAlbum(
					storedAlbums().filter((row) => !row.mbid),
					{
						barcode: release.barcode,
						title: releaseGroup.title,
						artist: releaseGroup.artist.name,
						primaryType: releaseGroup.primaryType
					}
				);
				if (match) {
					tx.update(albums)
						.set({ mbid: releaseGroup.mbid, releaseMbid: release.mbid })
						.where(eq(albums.id, match.id))
						.run();
					existing = tx
						.select({ id: albums.id, mediaItemId: albums.mediaItemId })
						.from(albums)
						.where(eq(albums.id, match.id))
						.get();
				}
			}
			if (existing) {
				const chosen: Partial<typeof albums.$inferInsert> = {};
				if (input.monitored !== undefined) chosen.monitored = input.monitored;
				if (input.qualityProfileId !== undefined) {
					chosen.qualityProfileId = input.qualityProfileId;
				}
				if (Object.keys(chosen).length > 0) {
					tx.update(albums).set(chosen).where(eq(albums.id, existing.id)).run();
				}
				if (input.monitored !== undefined) {
					tx.update(mediaItems)
						.set({ monitored: input.monitored })
						.where(eq(mediaItems.id, existing.mediaItemId))
						.run();
				}
				// Re-adding is normally a no-op, but "just the songs" still has to
				// apply the wanted titles to an album that is already stored.
				if (input.onlyTracks && input.onlyTracks.length > 0) {
					const wanted = new Set(input.onlyTracks.map((title) => coreTitle(title)));
					const rows = tx
						.select({ id: tracks.id, title: tracks.title })
						.from(tracks)
						.where(eq(tracks.albumId, existing.id))
						.all();
					for (const row of rows) {
						tx.update(tracks)
							.set({ monitored: wanted.has(coreTitle(row.title)) })
							.where(eq(tracks.id, row.id))
							.run();
					}
				}
				return {
					albumId: existing.id,
					mediaItemId: existing.mediaItemId,
					created: false
				} satisfies AddAlbumResult;
			}

			const mediaItemId = randomUUID();
			tx.insert(mediaItems)
				.values({
					id: mediaItemId,
					kind: 'album',
					title: releaseGroup.title,
					year: releaseGroup.year ?? null,
					libraryId: input.libraryId ?? null,
					rootFolderId: input.rootFolderId ?? null,
					monitored: input.monitored ?? true,
					providerRefs: { musicbrainz: releaseGroup.mbid }
				})
				.run();

			const albumId = randomUUID();
			tx.insert(albums)
				.values({
					id: albumId,
					mediaItemId,
					artistId,
					mbid: releaseGroup.mbid,
					releaseMbid: release.mbid,
					title: releaseGroup.title,
					year: releaseGroup.year ?? release.year ?? null,
					releaseDate: releaseGroup.firstReleaseDate ?? null,
					primaryType: releaseGroup.primaryType ?? null,
					secondaryTypes: releaseGroup.secondaryTypes,
					status: release.status ?? null,
					labelName: release.labelName ?? null,
					catalogNumber: release.catalogNumber ?? null,
					barcode: release.barcode ?? null,
					country: release.country ?? null,
					mediaCount: release.mediaCount,
					trackCount: release.trackCount,
					duration: release.duration,
					coverPath: input.coverPath ?? null,
					genres: releaseGroup.genres ?? [],
					libraryId: input.libraryId ?? null,
					rootFolderId: input.rootFolderId ?? null,
					monitored: input.monitored ?? true,
					qualityProfileId: input.qualityProfileId ?? null,
					hasFile: false
				})
				.run();

			if (release.tracks.length > 0) {
				tx.insert(tracks)
					.values(
						release.tracks.map((track) => ({
							id: randomUUID(),
							albumId,
							recordingMbid: track.recordingMbid ?? null,
							title: track.title,
							artistCredit: track.artistCredit ?? null,
							discNumber: track.discNumber,
							trackNumber: track.trackNumber,
							position: track.position,
							duration: track.duration ?? null,
							// Compare works, not strings: the playlist says "Song (Remastered)",
							// the album says "Song", and they are the same song.
							monitored: input.onlyTracks
								? input.onlyTracks.some((title) => coreTitle(title) === coreTitle(track.title))
								: true
						}))
					)
					.run();
			}

			return { albumId, mediaItemId, created: true } satisfies AddAlbumResult;
		});

		logger.info(
			{ albumId: result.albumId, mbid: releaseGroup.mbid, created: result.created },
			'[MusicAlbum] album add'
		);
		return result;
	}

	/**
	 * Store an album the catalog knows and MusicBrainz does not.
	 *
	 * The library's identity is the release-group mbid, which meant an album
	 * with no release group could not exist here at all - so a playlist of
	 * underground or brand-new music came back "could not be matched" while the
	 * catalog held the album, its tracklist and its date. The row is stored with
	 * `mbid` null and the catalog's id in `media_items.provider_refs`.
	 *
	 * Matched against the whole library, not only the MBID-less rows: the same
	 * album added earlier through MusicBrainz is found, not duplicated.
	 */
	addCatalogAlbum(input: AddCatalogAlbumInput): AddAlbumResult {
		const artistId = this.ensureArtistByName(input.artist, input.libraryId);

		const result = db.transaction((tx) => {
			const match = matchStoredAlbum(storedAlbums(), {
				deezerId: input.album.sourceId,
				barcode: input.album.barcode,
				title: input.album.title,
				artist: input.artist.name,
				primaryType: input.album.primaryType
			});
			const existing = match
				? tx
						.select({ id: albums.id, mediaItemId: albums.mediaItemId })
						.from(albums)
						.where(eq(albums.id, match.id))
						.get()
				: undefined;

			if (existing) {
				const chosen: Partial<typeof albums.$inferInsert> = {};
				if (input.monitored !== undefined) chosen.monitored = input.monitored;
				if (input.qualityProfileId !== undefined) {
					chosen.qualityProfileId = input.qualityProfileId;
				}
				if (Object.keys(chosen).length > 0) {
					tx.update(albums).set(chosen).where(eq(albums.id, existing.id)).run();
				}
				return {
					albumId: existing.id,
					mediaItemId: existing.mediaItemId,
					created: false
				} satisfies AddAlbumResult;
			}

			const mediaItemId = randomUUID();
			tx.insert(mediaItems)
				.values({
					id: mediaItemId,
					kind: 'album',
					title: input.album.title,
					year: input.album.year ?? null,
					libraryId: input.libraryId ?? null,
					rootFolderId: input.rootFolderId ?? null,
					monitored: input.monitored ?? true,
					providerRefs: { deezer: input.album.sourceId }
				})
				.run();

			const albumId = randomUUID();
			tx.insert(albums)
				.values({
					id: albumId,
					mediaItemId,
					artistId,
					// No release group exists; that is the point of this row.
					mbid: null,
					releaseMbid: null,
					title: input.album.title,
					year: input.album.year ?? null,
					releaseDate: input.album.releaseDate ?? null,
					primaryType: input.album.primaryType ?? null,
					barcode: input.album.barcode ?? null,
					secondaryTypes: [],
					trackCount: input.tracks.length,
					duration: input.tracks.reduce((total, track) => total + (track.duration ?? 0), 0),
					coverPath: input.coverPath ?? null,
					genres: [],
					libraryId: input.libraryId ?? null,
					rootFolderId: input.rootFolderId ?? null,
					monitored: input.monitored ?? true,
					qualityProfileId: input.qualityProfileId ?? null,
					hasFile: false
				})
				.run();

			if (input.tracks.length > 0) {
				tx.insert(tracks)
					.values(
						input.tracks.map((track, index) => ({
							id: randomUUID(),
							albumId,
							recordingMbid: null,
							title: track.title,
							artistCredit: input.artist.name,
							discNumber: track.discNumber ?? 1,
							trackNumber: track.trackNumber ?? index + 1,
							position: index + 1,
							duration: track.duration ?? null,
							monitored: input.onlyTracks
								? input.onlyTracks.some((title) => coreTitle(title) === coreTitle(track.title))
								: true
						}))
					)
					.run();
			}

			return { albumId, mediaItemId, created: true } satisfies AddAlbumResult;
		});

		logger.info(
			{
				albumId: result.albumId,
				source: 'deezer',
				sourceId: input.album.sourceId,
				created: result.created
			},
			'[MusicAlbum] catalog album add'
		);
		return result;
	}

	/**
	 * An artist with no MusicBrainz identity, matched by name.
	 *
	 * ensureArtist() keys on the mbid, and a null mbid would create a new artist
	 * row on every import of the same playlist. Matched by name regardless of
	 * whether the stored row already has an mbid of its own - a catalog add
	 * never knows one, but the same artist added earlier through MusicBrainz
	 * might, and reusing that row (without touching its mbid) is the only way
	 * a catalog-sourced album lands under the same artist instead of a
	 * duplicate "no mbid" one.
	 */
	private ensureArtistByName(
		artist: { name: string; mbid?: string | null },
		libraryId?: string | null
	): string {
		if (artist.mbid) return this.ensureArtist({ mbid: artist.mbid, name: artist.name }, libraryId);

		const existing = findStoredArtist(artist.name);
		if (existing) {
			if (libraryId && !existing.libraryId) {
				db.update(artists).set({ libraryId }).where(eq(artists.id, existing.id)).run();
			}
			return existing.id;
		}

		const id = randomUUID();
		db.insert(artists)
			.values({ id, mbid: null, name: artist.name, sortName: null, libraryId: libraryId ?? null })
			.run();
		return id;
	}

	/**
	 * Which release groups an "add this artist" run should take.
	 *
	 * The defaults are the ones that make a discography useful instead of noisy:
	 * albums and EPs only, no singles by default (an artist can have dozens, and
	 * each is a separate grab), and compilations/live/remix/secondary-type
	 * releases skipped unless asked for. Mixtape/Street is *not* excluded by
	 * default - for hip-hop it is the main body of work.
	 */
	filterReleaseGroups(
		releaseGroups: MusicReleaseGroup[],
		policy: Pick<AddArtistPolicy, 'primaryTypes' | 'excludeSecondaryTypes'>
	): MusicReleaseGroup[] {
		const primary = new Set(policy.primaryTypes ?? DEFAULT_ARTIST_PRIMARY_TYPES);
		const excluded = new Set(policy.excludeSecondaryTypes ?? DEFAULT_EXCLUDED_SECONDARY_TYPES);
		return releaseGroups.filter((group) => {
			if (!primary.has(group.primaryType ?? 'Album')) return false;
			return !(group.secondaryTypes ?? []).some((type) => excluded.has(type));
		});
	}

	/** Release-group ids already stored, so a re-run does not re-fetch them. */
	existingReleaseGroupMbids(artistId?: string): Set<string> {
		const rows = (
			artistId
				? db.select({ mbid: albums.mbid }).from(albums).where(eq(albums.artistId, artistId))
				: db.select({ mbid: albums.mbid }).from(albums)
		).all();
		return new Set(rows.flatMap((row) => (row.mbid ? [row.mbid] : [])));
	}

	/**
	 * One album update for everything the PATCH route can set. Validating first
	 * and writing once keeps a bad profile from applying the other fields.
	 */
	patchAlbum(
		albumId: string,
		patch: AlbumMetadataUpdate & { monitored?: boolean; qualityProfileId?: string | null }
	): boolean {
		if (
			patch.qualityProfileId !== undefined &&
			patch.qualityProfileId !== null &&
			!musicProfileService.get(patch.qualityProfileId)
		) {
			throw new ValidationError(`Unknown music quality profile: ${patch.qualityProfileId}`);
		}

		const values: Partial<typeof albums.$inferInsert> = {};
		if (patch.monitored !== undefined) values.monitored = patch.monitored;
		if (patch.qualityProfileId !== undefined) values.qualityProfileId = patch.qualityProfileId;
		if (patch.title !== undefined) {
			const title = patch.title.trim();
			if (!title) throw new ValidationError('Album title cannot be empty');
			values.title = title;
		}
		if (patch.year !== undefined) values.year = patch.year;
		if (patch.primaryType !== undefined) values.primaryType = patch.primaryType;
		if (patch.labelName !== undefined) values.labelName = patch.labelName;
		if (patch.catalogNumber !== undefined) values.catalogNumber = patch.catalogNumber;
		if (patch.barcode !== undefined) values.barcode = patch.barcode;
		if (patch.country !== undefined) values.country = patch.country;
		if (Object.keys(values).length === 0) return false;

		const result = db.update(albums).set(values).where(eq(albums.id, albumId)).run();
		return result.changes > 0;
	}

	/**
	 * Flip an album's monitored flag. Returns false when the id is unknown, so
	 * the route can answer 404 instead of pretending it updated something.
	 */
	setMonitored(albumId: string, monitored: boolean): boolean {
		const result = db.update(albums).set({ monitored }).where(eq(albums.id, albumId)).run();
		return result.changes > 0;
	}

	/**
	 * The album's quality ladder. `null` is a real value - "use the default" -
	 * and an unknown id is rejected instead of being stored and silently
	 * ignored at search time.
	 */
	setQualityProfile(albumId: string, profileId: string | null): boolean {
		if (profileId !== null && !musicProfileService.get(profileId)) {
			throw new ValidationError(`Unknown music quality profile: ${profileId}`);
		}

		const result = db
			.update(albums)
			.set({ qualityProfileId: profileId })
			.where(eq(albums.id, albumId))
			.run();
		return result.changes > 0;
	}

	/**
	 * Edit the metadata a person can actually know better than MusicBrainz:
	 * the release title and its edition facts. Identifiers (MBIDs) are not here
	 * - changing those is a re-match, not an edit.
	 */
	updateMetadata(albumId: string, patch: AlbumMetadataUpdate): boolean {
		const values: Partial<typeof albums.$inferInsert> = {};

		if (patch.title !== undefined) {
			const title = patch.title.trim();
			if (!title) throw new ValidationError('Album title cannot be empty');
			values.title = title;
		}
		if (patch.year !== undefined) values.year = patch.year;
		if (patch.primaryType !== undefined) values.primaryType = patch.primaryType;
		if (patch.labelName !== undefined) values.labelName = patch.labelName;
		if (patch.catalogNumber !== undefined) values.catalogNumber = patch.catalogNumber;
		if (patch.barcode !== undefined) values.barcode = patch.barcode;
		if (patch.country !== undefined) values.country = patch.country;

		if (Object.keys(values).length === 0) return false;

		const result = db.update(albums).set(values).where(eq(albums.id, albumId)).run();
		return result.changes > 0;
	}

	/**
	 * Re-read the release group and the chosen edition from MusicBrainz and
	 * write their facts back. The tracklist is reconciled by disc/track
	 * position so existing rows (and the files attached to them) keep their
	 * ids; an edition that shrank loses only rows with no file.
	 */
	async refreshAlbum(albumId: string): Promise<AlbumDetail> {
		const row = db
			.select({ id: albums.id, mbid: albums.mbid, releaseMbid: albums.releaseMbid })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!row) throw new NotFoundError('Album', albumId);
		if (!row.mbid) throw new ValidationError('This album has no MusicBrainz match to refresh');

		const { group, releases } = await musicBrainz.getReleaseGroupWithReleases(row.mbid);
		const chosen =
			releases.find((release) => release.mbid === row.releaseMbid) ?? pickPrimaryRelease(releases);
		if (!chosen) throw new ValidationError('MusicBrainz has no editions for this album');
		const release = await musicBrainz.getRelease(chosen.mbid);

		this.writeReleaseMetadata(albumId, group, release);
		logger.info({ albumId, releaseMbid: release.mbid }, '[MusicAlbum] album refreshed');
		return this.getAlbum(albumId)!;
	}

	/**
	 * Point the album at a different release group. The row and its files stay;
	 * the new group's identity and its primary edition's tracklist replace the
	 * old facts. The group must belong to this album's artist - moving an album
	 * between artists is an add, not a re-match.
	 */
	async rematchAlbum(albumId: string, releaseGroupMbid: string): Promise<AlbumDetail> {
		const row = db
			.select({
				id: albums.id,
				artistId: albums.artistId,
				artistMbid: artists.mbid,
				mbid: albums.mbid
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();
		if (!row) throw new NotFoundError('Album', albumId);
		if (row.mbid === releaseGroupMbid) {
			throw new ValidationError("That is already this album's match");
		}

		const { group, releases } = await musicBrainz.getReleaseGroupWithReleases(releaseGroupMbid);
		if (row.artistMbid && group.artist.mbid !== row.artistMbid) {
			throw new ValidationError(
				`That release group belongs to ${group.artist.name}, not this album's artist`
			);
		}
		const chosen = pickPrimaryRelease(releases);
		if (!chosen) throw new ValidationError('That release group has no editions');
		const release = await musicBrainz.getRelease(chosen.mbid);

		const clash = db
			.select({ id: albums.id })
			.from(albums)
			.where(and(eq(albums.mbid, group.mbid), eq(albums.artistId, row.artistId)))
			.get();
		if (clash && clash.id !== albumId) {
			throw new ValidationError('Another album in this library already has that match');
		}

		const owned = this.sameAlbumElsewhere(albumId, group, release);
		if (owned) throw new ValidationError(`"${owned.title}" in your library is already that album`);

		this.writeReleaseMetadata(albumId, group, release, { resetCover: true });
		logger.info(
			{ albumId, mbid: group.mbid, releaseMbid: release.mbid },
			'[MusicAlbum] album re-matched'
		);
		return this.getAlbum(albumId)!;
	}

	/** Re-read an album with no MusicBrainz id from the catalog it came from. */
	applyCatalogRefresh(albumId: string, catalog: CatalogAlbumResult): void {
		const row = db
			.select({ mediaItemId: albums.mediaItemId })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!row) throw new NotFoundError('Album', albumId);
		const { album, artist } = catalog;
		const next = catalog.tracks.map((track, index) => ({
			title: track.title,
			artistCredit: artist.name,
			discNumber: track.discNumber ?? 1,
			trackNumber: track.trackNumber ?? index + 1,
			position: index + 1,
			duration: track.duration
		}));

		db.transaction((tx) => {
			tx.update(albums)
				.set({
					title: album.title,
					year: album.year,
					releaseDate: album.releaseDate,
					primaryType: album.primaryType,
					barcode: album.barcode,
					trackCount: next.length,
					duration: next.reduce((total, track) => total + (track.duration ?? 0), 0),
					refreshedAt: new Date().toISOString()
				})
				.where(eq(albums.id, albumId))
				.run();
			const identity = tx
				.select({ providerRefs: mediaItems.providerRefs })
				.from(mediaItems)
				.where(eq(mediaItems.id, row.mediaItemId))
				.get();
			tx.update(mediaItems)
				.set({
					title: album.title,
					year: album.year,
					providerRefs: { ...(identity?.providerRefs ?? {}), deezer: album.sourceId }
				})
				.where(eq(mediaItems.id, row.mediaItemId))
				.run();
		});

		this.reconcileTracklist(albumId, next);
	}

	/** Another library album that is this release, by the rule Discover applies. */
	private sameAlbumElsewhere(albumId: string, group: MusicReleaseGroup, release: MusicRelease) {
		return matchStoredAlbum(
			storedAlbums().filter((row) => row.id !== albumId),
			{
				mbid: group.mbid,
				barcode: release.barcode,
				title: group.title,
				artist: group.artist.name,
				primaryType: group.primaryType
			}
		);
	}

	/**
	 * What re-matching would do, without doing it. Files stay on their disc and
	 * track position, so one is listed when that position holds another song.
	 */
	async previewRematch(albumId: string, releaseGroupMbid: string) {
		const album = db
			.select({ streamSource: albums.streamSource })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!album) throw new NotFoundError('Album', albumId);

		const { group, releases } = await musicBrainz.getReleaseGroupWithReleases(releaseGroupMbid);
		const chosen = pickPrimaryRelease(releases);
		if (!chosen) throw new ValidationError('That release group has no editions');
		const release = await musicBrainz.getRelease(chosen.mbid);

		const current = db.select().from(tracks).where(eq(tracks.albumId, albumId)).all();
		const next = new Map(
			release.tracks.map((track) => [
				`${track.discNumber}:${track.trackNumber ?? 0}`,
				coreTitle(track.title)
			])
		);
		const playable = current.filter((track) => track.hasFile || album.streamSource);
		const owned = this.sameAlbumElsewhere(albumId, group, release);
		return {
			conflict: owned ? { id: owned.id, title: owned.title } : null,
			currentTracks: current.length,
			nextTracks: release.tracks.length,
			playable: playable.length,
			mismatched: playable
				.filter(
					(track) =>
						next.get(`${track.discNumber ?? 1}:${track.trackNumber ?? 0}`) !==
						coreTitle(track.title)
				)
				.map((track) => track.title)
		};
	}

	/** Write the group/edition facts and reconcile the tracklist in one place. */
	private writeReleaseMetadata(
		albumId: string,
		group: MusicReleaseGroup,
		release: MusicRelease,
		options: { resetCover?: boolean } = {}
	): void {
		const row = db
			.select({ mediaItemId: albums.mediaItemId })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!row) throw new NotFoundError('Album', albumId);

		db.transaction((tx) => {
			tx.update(albums)
				.set({
					mbid: group.mbid,
					releaseMbid: release.mbid,
					title: group.title,
					year: group.year ?? release.year ?? null,
					releaseDate: group.firstReleaseDate ?? null,
					primaryType: group.primaryType ?? null,
					secondaryTypes: group.secondaryTypes,
					genres: group.genres ?? [],
					status: release.status ?? null,
					labelName: release.labelName ?? null,
					catalogNumber: release.catalogNumber ?? null,
					barcode: release.barcode ?? null,
					country: release.country ?? null,
					mediaCount: release.mediaCount,
					trackCount: release.trackCount,
					duration: release.duration,
					...(options.resetCover ? { coverPath: null } : {}),
					refreshedAt: new Date().toISOString()
				})
				.where(eq(albums.id, albumId))
				.run();

			const identity = tx
				.select({ providerRefs: mediaItems.providerRefs })
				.from(mediaItems)
				.where(eq(mediaItems.id, row.mediaItemId))
				.get();
			tx.update(mediaItems)
				.set({
					title: group.title,
					year: group.year ?? release.year ?? null,
					providerRefs: { ...(identity?.providerRefs ?? {}), musicbrainz: group.mbid }
				})
				.where(eq(mediaItems.id, row.mediaItemId))
				.run();
		});

		this.reconcileTracklist(albumId, release.tracks);
	}

	/**
	 * Keep track ids stable across a re-read: the same disc/track position is
	 * the same row, so `track_files.track_id` survives. Rows the new edition no
	 * longer has are deleted only when nothing on disk points at them.
	 */
	private reconcileTracklist(albumId: string, nextTracks: MusicTrack[]): void {
		const existing = db
			.select({
				id: tracks.id,
				discNumber: tracks.discNumber,
				trackNumber: tracks.trackNumber,
				hasFile: tracks.hasFile
			})
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.all();
		const byPosition = new Map(
			existing.map((track) => [`${track.discNumber ?? 1}:${track.trackNumber ?? 0}`, track])
		);
		const kept = new Set<string>();

		db.transaction((tx) => {
			for (const track of nextTracks) {
				const match = byPosition.get(`${track.discNumber}:${track.trackNumber ?? 0}`);
				if (match) {
					kept.add(match.id);
					tx.update(tracks)
						.set({
							recordingMbid: track.recordingMbid ?? null,
							title: track.title,
							artistCredit: track.artistCredit ?? null,
							position: track.position,
							duration: track.duration ?? null
						})
						.where(eq(tracks.id, match.id))
						.run();
					continue;
				}
				tx.insert(tracks)
					.values({
						albumId,
						recordingMbid: track.recordingMbid ?? null,
						title: track.title,
						artistCredit: track.artistCredit ?? null,
						discNumber: track.discNumber,
						trackNumber: track.trackNumber,
						position: track.position,
						duration: track.duration ?? null
					})
					.run();
			}

			const leftovers = existing.filter((track) => !kept.has(track.id));
			if (leftovers.length === 0) return;
			const referenced = new Set(
				tx
					.select({ trackId: trackFiles.trackId })
					.from(trackFiles)
					.where(
						inArray(
							trackFiles.trackId,
							leftovers.map((track) => track.id)
						)
					)
					.all()
					.flatMap((file) => (file.trackId ? [file.trackId] : []))
			);
			for (const leftover of leftovers) {
				if (leftover.hasFile || referenced.has(leftover.id)) continue;
				tx.delete(tracks).where(eq(tracks.id, leftover.id)).run();
			}
		});

		logger.info(
			{ albumId, tracks: nextTracks.length, kept: kept.size },
			'[MusicAlbum] tracklist reconciled'
		);
	}

	/**
	 * Remove an album and its tracklist. The `media_items` identity row is
	 * deleted with it - that row exists only to carry this album's cross-cutting
	 * links, and leaving it behind would strand them on a subject that no longer
	 * exists. Files on disk are never touched: this is a catalogue write, and
	 * the movie/series delete paths behave the same way.
	 */
	/** Stop anything still downloading for this album before its rows go. */
	async cancelDownloadsForAlbum(albumId: string): Promise<void> {
		const album = db
			.select({ mediaItemId: albums.mediaItemId })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!album) return;
		const rows = db
			.select({
				id: downloadQueue.id,
				downloadClientId: downloadQueue.downloadClientId,
				protocol: downloadQueue.protocol,
				infoHash: downloadQueue.infoHash,
				downloadId: downloadQueue.downloadId
			})
			.from(downloadQueue)
			.where(eq(downloadQueue.mediaItemId, album.mediaItemId))
			.all();
		await cancelQueuedDownloads(rows);
	}

	/** Same, for every album under an artist. */
	async cancelDownloadsForArtist(artistId: string): Promise<void> {
		const mediaItemIds = db
			.select({ mediaItemId: albums.mediaItemId })
			.from(albums)
			.where(eq(albums.artistId, artistId))
			.all()
			.map((row) => row.mediaItemId);
		if (mediaItemIds.length === 0) return;
		const rows = db
			.select({
				id: downloadQueue.id,
				downloadClientId: downloadQueue.downloadClientId,
				protocol: downloadQueue.protocol,
				infoHash: downloadQueue.infoHash,
				downloadId: downloadQueue.downloadId
			})
			.from(downloadQueue)
			.where(inArray(downloadQueue.mediaItemId, mediaItemIds))
			.all();
		await cancelQueuedDownloads(rows);
	}

	/**
	 * Albums whose effective ladder is `profileId`. Effective means the same
	 * album -> artist -> library -> default walk a grab uses, not just the
	 * album's own column.
	 */
	albumIdsForEffectiveProfile(profileId: string): string[] {
		return db
			.select({
				id: albums.id,
				albumProfile: albums.qualityProfileId,
				artistProfile: artists.qualityProfileId,
				libraryProfile: libraries.qualityProfileId
			})
			.from(albums)
			.leftJoin(artists, eq(albums.artistId, artists.id))
			.leftJoin(libraries, eq(albums.libraryId, libraries.id))
			.all()
			.filter(
				(row) =>
					musicProfileService.resolve(row.albumProfile, row.artistProfile, row.libraryProfile)
						.id === profileId
			)
			.map((row) => row.id);
	}

	/** The fields the cover route needs, without the tracklist. */
	getAlbumCoverInfo(albumId: string): {
		coverPath: string | null;
		releaseMbid: string | null;
		releaseGroupMbid: string | null;
		albumPath: string | null;
		/** Set when MusicBrainz has no release group for this album at all. */
		deezerAlbumId: string | null;
	} | null {
		const row = db
			.select({
				coverPath: albums.coverPath,
				releaseMbid: albums.releaseMbid,
				releaseGroupMbid: albums.mbid,
				albumPath: albums.path,
				providerRefs: mediaItems.providerRefs
			})
			.from(albums)
			.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId))
			.where(eq(albums.id, albumId))
			.get();
		if (!row) return null;
		const { providerRefs, ...rest } = row;
		return { ...rest, deezerAlbumId: providerRefs?.deezer ?? null };
	}

	deleteAlbum(albumId: string): boolean {
		const row = db
			.select({ mediaItemId: albums.mediaItemId })
			.from(albums)
			.where(eq(albums.id, albumId))
			.get();
		if (!row) return false;

		db.transaction((tx) => {
			tx.delete(albums).where(eq(albums.id, albumId)).run();
			tx.delete(mediaItems).where(eq(mediaItems.id, row.mediaItemId)).run();
		});
		logger.info({ albumId }, '[MusicAlbum] album removed');
		return true;
	}

	/**
	 * Albums for the library list, artist-major then chronological. `artistId`
	 * narrows it to one artist's discography for the artist page.
	 */
	listAlbums(
		options: {
			libraryId?: string | null;
			artistId?: string | null;
			hidden?: HiddenLibraries;
		} = {}
	): AlbumSummary[] {
		const base = db
			.select({
				id: albums.id,
				title: albums.title,
				artistId: albums.artistId,
				artistName: artists.name,
				artistMbid: artists.mbid,
				year: albums.year,
				trackCount: albums.trackCount,
				duration: albums.duration,
				hasFile: albums.hasFile,
				streamSource: albums.streamSource,
				monitored: albums.monitored,
				coverPath: albums.coverPath,
				genres: albums.genres,
				path: albums.path,
				releaseMbid: albums.releaseMbid,
				libraryId: albums.libraryId,
				qualityProfileId: albums.qualityProfileId,
				providerRefs: mediaItems.providerRefs,
				partiallyMonitored: albumPartiallyMonitoredSql,
				sizeBytes: sql<number>`COALESCE(SUM(${trackFiles.sizeBytes}), 0)`
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId))
			.leftJoin(trackFiles, eq(trackFiles.albumId, albums.id));

		const rows = base
			.where(
				and(
					options.libraryId ? eq(albums.libraryId, options.libraryId) : undefined,
					options.artistId ? eq(albums.artistId, options.artistId) : undefined,
					visibleAlbum(options.hidden ?? NOTHING_HIDDEN)
				)
			)
			.groupBy(albums.id)
			.orderBy(asc(artists.name), asc(albums.year), asc(albums.title))
			.all();

		return rows.map(({ releaseMbid, providerRefs, ...row }) => ({
			...row,
			sizeBytes: Number(row.sizeBytes),
			partiallyMonitored: Boolean(row.partiallyMonitored),
			hasCover: Boolean(row.coverPath ?? releaseMbid ?? providerRefs?.deezer)
		}));
	}

	/**
	 * The album whose cover an artist tile falls back to when it has no photo
	 * of its own - same ordering (year, then title) and "has art worth
	 * showing" condition as the subquery `listArtistsPage` embeds per row, as
	 * a standalone lookup for the single-artist image route.
	 */
	firstAlbumWithCover(artistId: string, hidden: HiddenLibraries = NOTHING_HIDDEN): string | null {
		return (
			db
				.select({ id: albums.id })
				.from(albums)
				.leftJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId))
				.where(
					and(
						eq(albums.artistId, artistId),
						visibleAlbum(hidden),
						sql`(${albums.coverPath} is not null or ${albums.releaseMbid} is not null or json_extract(${mediaItems.providerRefs}, '$.deezer') is not null)`
					)
				)
				.orderBy(asc(albums.year), asc(albums.title))
				.limit(1)
				.get()?.id ?? null
		);
	}

	/**
	 * One page of the album list, filtered and sorted in SQL. The page used to
	 * receive every album and narrow in the browser; this is the query behind the
	 * window it shows instead, so a large library costs one page, not all rows.
	 */
	listAlbumsPage(options: AlbumPageOptions = {}): AlbumPage {
		const defaultProfileId = musicProfileService.defaultQualityProfile().id;
		const where = albumFilter(options, defaultProfileId);

		const total =
			db
				.select({ value: count() })
				.from(albums)
				.innerJoin(artists, eq(albums.artistId, artists.id))
				.leftJoin(libraries, musicLibraryJoin)
				.where(where)
				.get()?.value ?? 0;

		const rows = db
			.select({
				id: albums.id,
				title: albums.title,
				artistId: albums.artistId,
				artistName: artists.name,
				artistMbid: artists.mbid,
				year: albums.year,
				primaryType: albums.primaryType,
				added: albums.added,
				trackCount: albums.trackCount,
				duration: albums.duration,
				hasFile: albums.hasFile,
				streamSource: albums.streamSource,
				monitored: albums.monitored,
				coverPath: albums.coverPath,
				genres: albums.genres,
				path: albums.path,
				releaseMbid: albums.releaseMbid,
				libraryId: albums.libraryId,
				qualityProfileId: albums.qualityProfileId,
				effectiveProfileId: effectiveProfileSql(defaultProfileId),
				artistMonitored: artists.monitored,
				partiallyMonitored: albumPartiallyMonitoredSql,
				providerRefs: mediaItems.providerRefs,
				sizeBytes: sql<number>`COALESCE(SUM(${trackFiles.sizeBytes}), 0)`,
				// A correlated subquery, not another join: a second 1:many join
				// here (alongside trackFiles) would multiply rows and corrupt the
				// size sum above. An album is a group of tracks the way a season
				// is a group of episodes, so the card needs this count the same
				// way a series needs `episodeFileCount`. A stream-backed album has
				// no per-track files of its own - it is served as a whole unit, the
				// same "downloaded" and "missing" already treat it as - so every
				// track counts as present rather than reading as 0 of n.
				fileTrackCount: sql<number>`case when ${albums.streamSource} is not null then COALESCE(${albums.trackCount}, 0) else (select count(*) from ${tracks} where ${tracks.albumId} = ${albums.id} and ${tracks.hasFile} = 1) end`
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId))
			.leftJoin(libraries, musicLibraryJoin)
			.leftJoin(trackFiles, eq(trackFiles.albumId, albums.id))
			.where(where)
			.groupBy(albums.id)
			.orderBy(...albumOrder(options.sort))
			.limit(pageLimit(options.limit))
			.offset(pageOffset(options.offset))
			.all();

		return {
			rows: rows.map(({ releaseMbid, providerRefs, ...row }) => ({
				...row,
				sizeBytes: Number(row.sizeBytes),
				fileTrackCount: Number(row.fileTrackCount),
				partiallyMonitored: Boolean(row.partiallyMonitored),
				hasCover: Boolean(row.coverPath ?? releaseMbid ?? providerRefs?.deezer)
			})),
			total
		};
	}

	/**
	 * Every album id matching the list filters. "Select all" and "Monitor all"
	 * mean the filtered shelf, not only the rows already scrolled into view.
	 */
	listAlbumIds(options: MusicLibraryFilter = {}): string[] {
		const defaultProfileId = musicProfileService.defaultQualityProfile().id;
		return db
			.select({ id: albums.id })
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.leftJoin(libraries, musicLibraryJoin)
			.where(albumFilter(options, defaultProfileId))
			.orderBy(asc(artists.name), asc(albums.year), asc(albums.title))
			.all()
			.map((row) => row.id);
	}

	/** The header counts, without loading a row. */
	countLibrary(hidden: HiddenLibraries = NOTHING_HIDDEN): {
		albums: number;
		missing: number;
		monitored: number;
	} {
		const row = db
			.select({
				albums: count(),
				missing: sql<number>`sum(case when ${albums.hasFile} = 0 and ${albums.streamSource} is null then 1 else 0 end)`,
				monitored: sql<number>`sum(case when ${albums.monitored} = 1 then 1 else 0 end)`
			})
			.from(albums)
			.where(visibleAlbum(hidden))
			.get();
		return {
			albums: row?.albums ?? 0,
			missing: Number(row?.missing ?? 0),
			monitored: Number(row?.monitored ?? 0)
		};
	}

	/** One album with its tracklist, or null when the id is unknown. */
	getAlbum(albumId: string): AlbumDetail | null {
		const row = db
			.select({
				id: albums.id,
				title: albums.title,
				artistId: albums.artistId,
				artistName: artists.name,
				artistMbid: artists.mbid,
				year: albums.year,
				trackCount: albums.trackCount,
				hasFile: albums.hasFile,
				streamSource: albums.streamSource,
				qualityProfileId: albums.qualityProfileId,
				libraryId: albums.libraryId,
				artistMonitored: artists.monitored,
				monitored: albums.monitored,
				coverPath: albums.coverPath,
				genres: albums.genres,
				path: albums.path,
				releaseMbid: albums.releaseMbid,
				mbid: albums.mbid,
				firstReleaseDate: albums.releaseDate,
				primaryType: albums.primaryType,
				secondaryTypes: albums.secondaryTypes,
				status: albums.status,
				labelName: albums.labelName,
				catalogNumber: albums.catalogNumber,
				barcode: albums.barcode,
				country: albums.country,
				mediaCount: albums.mediaCount,
				duration: albums.duration,
				added: albums.added,
				providerRefs: mediaItems.providerRefs
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId))
			.where(eq(albums.id, albumId))
			.get();
		if (!row) return null;

		const trackRows = db
			.select({
				id: tracks.id,
				title: tracks.title,
				artistCredit: tracks.artistCredit,
				discNumber: tracks.discNumber,
				trackNumber: tracks.trackNumber,
				position: tracks.position,
				duration: tracks.duration,
				hasFile: tracks.hasFile,
				monitored: tracks.monitored,
				streamMissAt: tracks.streamMissAt
			})
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.orderBy(asc(tracks.position))
			.all();

		const fileRows = db
			.select({
				id: trackFiles.id,
				trackId: trackFiles.trackId,
				trackTitle: tracks.title,
				relativePath: trackFiles.relativePath,
				sizeBytes: trackFiles.sizeBytes,
				format: trackFiles.format,
				bitrateKbps: trackFiles.bitrateKbps,
				bitDepth: trackFiles.bitDepth,
				sampleRateHz: trackFiles.sampleRateHz,
				duration: trackFiles.duration
			})
			.from(trackFiles)
			.leftJoin(tracks, eq(trackFiles.trackId, tracks.id))
			.where(eq(trackFiles.albumId, albumId))
			.all();

		const fileByTrackId = new Map(
			fileRows.filter((file) => file.trackId !== null).map((file) => [file.trackId as string, file])
		);

		const { providerRefs, ...albumRow } = row;
		return {
			...albumRow,
			deezerAlbumId: providerRefs?.deezer ?? null,
			sizeBytes: fileRows.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0),
			hasCover: Boolean(row.coverPath ?? row.releaseMbid ?? providerRefs?.deezer),
			tracks: trackRows.map(({ streamMissAt, ...track }) => {
				const file = fileByTrackId.get(track.id) ?? null;
				return {
					...track,
					streamSource: row.streamSource,
					streamUnavailable:
						row.streamSource !== null &&
						streamMissAt !== null &&
						streamMissAt > Date.now() - STREAM_MISS_RETRY_MS,
					file: file
						? {
								id: file.id,
								relativePath: file.relativePath,
								sizeBytes: file.sizeBytes,
								format: file.format,
								bitrateKbps: file.bitrateKbps,
								bitDepth: file.bitDepth,
								sampleRateHz: file.sampleRateHz
							}
						: null
				};
			}),
			files: fileRows
		};
	}
}

export const musicAlbumService = new MusicAlbumService();
