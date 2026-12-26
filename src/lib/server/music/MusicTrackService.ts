import { and, asc, count, desc, eq, inArray, isNotNull, isNull, like, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks, trackFiles } from '#lib/server/db/schema.js';
import { NotFoundError } from '#lib/errors/index.js';
import { inMusicLibrary } from './library-query.js';
import {
	NOTHING_HIDDEN,
	visibleAlbum,
	type HiddenLibraries
} from '#lib/server/library/visibility.js';

/** The track's own file, the way an episode row reads its file record. */
export interface TrackFileInfo {
	id: string;
	relativePath: string;
	sizeBytes: number | null;
	format: string | null;
	bitrateKbps: number | null;
	bitDepth: number | null;
	sampleRateHz: number | null;
}

/** One song row: the track plus the album and artist it belongs to. */
export interface TrackRow {
	id: string;
	albumId: string;
	albumTitle: string;
	artistId: string;
	artistName: string;
	title: string;
	artistCredit: string | null;
	discNumber: number | null;
	trackNumber: number | null;
	position: number | null;
	duration: number | null;
	explicit: boolean | null;
	hasFile: boolean | null;
	monitored: boolean | null;
	/** Non-null when the album is served by shortcuts, not local files. */
	streamSource: string | null;
	/** Null when the track has no file of its own (missing, or stream-backed). */
	file: TrackFileInfo | null;
	albumMonitored?: boolean | null;
	artistMonitored?: boolean | null;
}

/**
 * Song-level reads.
 *
 * Albums are what gets acquired, but "where is that track" is a real question
 * in a music library - the same way an episode is searchable without opening
 * its season. This is a read-only projection over the tracklist; nothing here
 * writes, and a track never becomes an acquisition subject of its own.
 */
export interface TrackPageOptions {
	q?: string;
	file?: 'all' | 'downloaded' | 'missing';
	libraryId?: string | null;
	artistId?: string | null;
	/** A profile-scoped set, resolved by the caller; empty means no rows. */
	albumIds?: string[];
	/** Libraries whose songs are left out. */
	hidden?: HiddenLibraries;
	sort?: 'title-asc' | 'artist-asc' | 'album-asc' | 'duration-desc';
	offset?: number;
	limit?: number;
}

export class MusicTrackService {
	/** Counts for the page header, without loading a row. */
	countTracks(): number {
		return db.select({ value: count() }).from(tracks).get()?.value ?? 0;
	}

	/**
	 * One page of songs, filtered and sorted in SQL. The library list renders a
	 * window at a time; this is the query behind that window.
	 */
	listTracksPage(options: TrackPageOptions = {}): { rows: TrackRow[]; total: number } {
		const conditions = [
			options.albumIds ? inArray(tracks.albumId, options.albumIds) : undefined,
			visibleAlbum(options.hidden ?? NOTHING_HIDDEN),
			options.libraryId ? inMusicLibrary(options.libraryId) : undefined,
			options.artistId ? eq(albums.artistId, options.artistId) : undefined,
			options.file === 'downloaded'
				? // A streaming album's tracks have no file of their own but are
					// playable, so they count as downloaded the same way the album
					// itself does.
					or(eq(tracks.hasFile, true), isNotNull(albums.streamSource))
				: options.file === 'missing'
					? // A streaming album has no files but is not missing its music.
						and(eq(tracks.hasFile, false), isNull(albums.streamSource))
					: undefined
		];
		for (const needle of (options.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)) {
			const pattern = `%${needle}%`;
			conditions.push(
				or(like(tracks.title, pattern), like(albums.title, pattern), like(artists.name, pattern))!
			);
		}
		const where =
			conditions.filter(Boolean).length > 0 ? and(...conditions.filter(Boolean)) : undefined;

		const total =
			db
				.select({ value: count() })
				.from(tracks)
				.innerJoin(albums, eq(tracks.albumId, albums.id))
				.innerJoin(artists, eq(albums.artistId, artists.id))
				.where(where)
				.get()?.value ?? 0;

		const order =
			options.sort === 'artist-asc'
				? [asc(artists.name), asc(albums.title), asc(tracks.position)]
				: options.sort === 'album-asc'
					? [asc(albums.title), asc(tracks.position)]
					: options.sort === 'duration-desc'
						? [desc(tracks.duration), asc(tracks.title)]
						: [asc(tracks.title), asc(artists.name)];

		const rows = db
			.select({
				id: tracks.id,
				albumId: tracks.albumId,
				albumTitle: albums.title,
				artistId: albums.artistId,
				artistName: artists.name,
				title: tracks.title,
				artistCredit: tracks.artistCredit,
				discNumber: tracks.discNumber,
				trackNumber: tracks.trackNumber,
				position: tracks.position,
				duration: tracks.duration,
				explicit: tracks.explicit,
				hasFile: tracks.hasFile,
				monitored: tracks.monitored,
				albumMonitored: albums.monitored,
				artistMonitored: artists.monitored,
				streamSource: albums.streamSource,
				fileId: trackFiles.id,
				fileRelativePath: trackFiles.relativePath,
				fileSizeBytes: trackFiles.sizeBytes,
				fileFormat: trackFiles.format,
				fileBitrateKbps: trackFiles.bitrateKbps,
				fileBitDepth: trackFiles.bitDepth,
				fileSampleRateHz: trackFiles.sampleRateHz
			})
			.from(tracks)
			.innerJoin(albums, eq(tracks.albumId, albums.id))
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.leftJoin(trackFiles, eq(trackFiles.trackId, tracks.id))
			.where(where)
			.orderBy(...order)
			.limit(options.limit ?? 90)
			.offset(options.offset ?? 0)
			.all();

		return { rows: rows.map(toTrackRow), total };
	}

	listTracks(
		options: {
			libraryId?: string | null;
			artistId?: string | null;
			hidden?: HiddenLibraries;
		} = {}
	): TrackRow[] {
		const base = db
			.select({
				id: tracks.id,
				albumId: tracks.albumId,
				albumTitle: albums.title,
				artistId: albums.artistId,
				artistName: artists.name,
				title: tracks.title,
				artistCredit: tracks.artistCredit,
				discNumber: tracks.discNumber,
				trackNumber: tracks.trackNumber,
				position: tracks.position,
				duration: tracks.duration,
				explicit: tracks.explicit,
				hasFile: tracks.hasFile,
				monitored: tracks.monitored,
				streamSource: albums.streamSource,
				fileId: trackFiles.id,
				fileRelativePath: trackFiles.relativePath,
				fileSizeBytes: trackFiles.sizeBytes,
				fileFormat: trackFiles.format,
				fileBitrateKbps: trackFiles.bitrateKbps,
				fileBitDepth: trackFiles.bitDepth,
				fileSampleRateHz: trackFiles.sampleRateHz
			})
			.from(tracks)
			.innerJoin(albums, eq(tracks.albumId, albums.id))
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.leftJoin(trackFiles, eq(trackFiles.trackId, tracks.id));

		const conditions = [
			visibleAlbum(options.hidden ?? NOTHING_HIDDEN),
			options.libraryId ? inMusicLibrary(options.libraryId) : undefined,
			options.artistId ? eq(albums.artistId, options.artistId) : undefined
		].filter(Boolean);

		return base
			.where(conditions.length > 0 ? and(...conditions) : undefined)
			.orderBy(
				asc(artists.name),
				asc(albums.year),
				asc(albums.title),
				asc(tracks.discNumber),
				asc(tracks.position)
			)
			.all()
			.map(toTrackRow);
	}

	/**
	 * Flip one track's own monitored flag - whether a playlist-imported extra
	 * or an unwanted bonus track should be searched/grabbed for, independent
	 * of the album's own monitor state.
	 */
	setMonitored(trackId: string, monitored: boolean): void {
		const result = db.update(tracks).set({ monitored }).where(eq(tracks.id, trackId)).run();
		if (result.changes === 0) throw new NotFoundError('Track', trackId);
	}
}

export const musicTrackService = new MusicTrackService();

/** Flattened join columns -> the nested `file` shape callers actually want. */
function toTrackRow(row: {
	id: string;
	albumId: string;
	albumTitle: string;
	artistId: string;
	artistName: string;
	title: string;
	artistCredit: string | null;
	discNumber: number | null;
	trackNumber: number | null;
	position: number | null;
	duration: number | null;
	explicit: boolean | null;
	hasFile: boolean | null;
	monitored: boolean | null;
	/** Only the paged list reads it, to lock the toggle of an unmonitored album. */
	albumMonitored?: boolean | null;
	artistMonitored?: boolean | null;
	streamSource: string | null;
	fileId: string | null;
	fileRelativePath: string | null;
	fileSizeBytes: number | null;
	fileFormat: string | null;
	fileBitrateKbps: number | null;
	fileBitDepth: number | null;
	fileSampleRateHz: number | null;
}): TrackRow {
	const {
		fileId,
		fileRelativePath,
		fileSizeBytes,
		fileFormat,
		fileBitrateKbps,
		fileBitDepth,
		fileSampleRateHz,
		...rest
	} = row;
	return {
		...rest,
		file:
			fileId && fileRelativePath
				? {
						id: fileId,
						relativePath: fileRelativePath,
						sizeBytes: fileSizeBytes,
						format: fileFormat,
						bitrateKbps: fileBitrateKbps,
						bitDepth: fileBitDepth,
						sampleRateHz: fileSampleRateHz
					}
				: null
	};
}
