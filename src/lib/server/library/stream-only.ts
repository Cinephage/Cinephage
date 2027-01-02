/**
 * Stream-only library entries ("Stream" / "Watch"): add (or reuse) a title,
 * pin it to the built-in streamer profile, and write permanent `.strm` files
 * so it plays immediately without a request or a download.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { movies, series } from '#lib/server/db/schema.js';
import { ValidationError } from '#lib/errors/index.js';
import { addMovieToLibrary } from './add/add-movie.js';
import { addSeriesToLibrary } from './add/add-series.js';
import { resolveDefaultRootFolderId } from './default-root-folder.js';
import {
	createEpisodeStreamFiles,
	createMovieStreamFile
} from '#lib/server/streaming/stream-placeholders.js';

export interface StreamOnlyAddResult {
	mediaType: 'movie' | 'series';
	tmdbId: number;
	created: boolean;
	movieId?: string;
	seriesId?: string;
	fileId?: string;
	written: number;
}

/** Optional series scope: only these episodes get `.strm` files. */
export interface StreamOnlyScope {
	seasons?: number[];
	episodes?: Array<{ seasonNumber: number; episodeNumber: number }>;
}

export async function addStreamOnlyTitle(
	mediaType: 'movie' | 'series',
	tmdbId: number,
	scope?: StreamOnlyScope
): Promise<StreamOnlyAddResult> {
	if (mediaType === 'movie') {
		const [existing] = await db
			.select({ id: movies.id, scoringProfileId: movies.scoringProfileId })
			.from(movies)
			.where(eq(movies.tmdbId, tmdbId))
			.limit(1);
		let movieId = existing?.id;
		let created = false;
		if (!movieId) {
			const rootFolderId = await resolveDefaultRootFolderId('movie', tmdbId);
			if (!rootFolderId) {
				throw new ValidationError('No writable root folder is configured for movies');
			}
			const added = await addMovieToLibrary({
				tmdbId,
				rootFolderId,
				scoringProfileId: 'streamer',
				monitored: true,
				minimumAvailability: 'released',
				availabilityDelay: 0,
				searchOnAdd: false,
				wantsSubtitles: false
			});
			movieId = added.movieId;
			created = added.outcome === 'added';
		}
		// Never re-pin an existing real library movie to the streamer profile
		// (it disables subtitle auto-sync); only new or already stream-only
		// entries belong on it.
		if (!existing || existing.scoringProfileId === 'streamer') {
			await db.update(movies).set({ scoringProfileId: 'streamer' }).where(eq(movies.id, movieId));
		}
		const file = await createMovieStreamFile(movieId);
		if (!file.written && !file.fileId) {
			throw new ValidationError(file.reason ?? 'Could not write the stream file');
		}
		return {
			mediaType,
			tmdbId,
			created,
			movieId,
			fileId: file.fileId,
			written: file.count
		};
	}

	const [existingSeries] = await db
		.select({ id: series.id, scoringProfileId: series.scoringProfileId })
		.from(series)
		.where(eq(series.tmdbId, tmdbId))
		.limit(1);
	let seriesId = existingSeries?.id;
	let created = false;
	if (!seriesId) {
		const rootFolderId = await resolveDefaultRootFolderId('series', tmdbId);
		if (!rootFolderId) {
			throw new ValidationError('No writable root folder is configured for TV');
		}
		const added = await addSeriesToLibrary({
			tmdbId,
			rootFolderId,
			scoringProfileId: 'streamer',
			monitored: true,
			seasonFolder: true,
			seriesType: 'standard',
			monitorType: 'all',
			monitorNewItems: 'all',
			monitorSpecials: false,
			searchOnAdd: false,
			wantsSubtitles: false
		});
		seriesId = added.seriesId;
		created = added.outcome === 'added';
	}
	if (!existingSeries || existingSeries.scoringProfileId === 'streamer') {
		await db.update(series).set({ scoringProfileId: 'streamer' }).where(eq(series.id, seriesId));
	}
	const files = await createEpisodeStreamFiles(seriesId, scope ?? { all: true });
	if (!files.written && !files.fileId) {
		throw new ValidationError(files.reason ?? 'Could not write stream files');
	}
	return {
		mediaType,
		tmdbId,
		created,
		seriesId,
		fileId: files.fileId,
		written: files.count
	};
}
