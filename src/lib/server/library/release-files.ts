/**
 * Unmatch for movies and episodes: the files stay on disk and move to the
 * Unmatched page, where they wait to be matched by hand. A library scan relinks
 * whatever is still there, the same as any other untracked file.
 */
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	episodes,
	movieFiles,
	movies,
	rootFolders,
	series,
	unmatchedFiles
} from '#lib/server/db/schema.js';

interface ReleasedFile {
	relativePath: string;
	size: number | null;
}

interface ReleasedEpisodeFile extends ReleasedFile {
	seasonNumber: number;
	episodeIds: string[] | null;
}

function writeReleased(row: typeof unmatchedFiles.$inferInsert) {
	const released = { ...row, reason: 'released', discoveredAt: new Date().toISOString() };
	db.insert(unmatchedFiles)
		.values(released)
		.onConflictDoUpdate({ target: unmatchedFiles.path, set: released })
		.run();
}

/** Call before the movie's file rows are deleted. */
export function releaseMovieFiles(movieId: string, fileId?: string): void {
	const movie = db
		.select({
			tmdbId: movies.tmdbId,
			title: movies.title,
			year: movies.year,
			path: movies.path,
			rootFolderId: movies.rootFolderId,
			rootPath: rootFolders.path
		})
		.from(movies)
		.innerJoin(rootFolders, eq(movies.rootFolderId, rootFolders.id))
		.where(eq(movies.id, movieId))
		.get();
	if (!movie) return;

	const released = db
		.select()
		.from(movieFiles)
		.where(eq(movieFiles.movieId, movieId))
		.all()
		.filter((file) => !fileId || file.id === fileId);
	for (const file of released) {
		writeReleased({
			path: join(movie.rootPath, movie.path, file.relativePath),
			rootFolderId: movie.rootFolderId,
			mediaType: 'movie',
			size: file.size,
			parsedTitle: movie.title,
			parsedYear: movie.year,
			suggestedMatches: [
				{ tmdbId: movie.tmdbId, title: movie.title, year: movie.year ?? undefined, confidence: 1 }
			]
		});
	}
}

/** Call before the episode file rows are deleted. */
export function releaseEpisodeFiles(seriesId: string, files: ReleasedEpisodeFile[]): void {
	const show = db
		.select({
			tmdbId: series.tmdbId,
			title: series.title,
			year: series.year,
			path: series.path,
			rootFolderId: series.rootFolderId,
			rootPath: rootFolders.path
		})
		.from(series)
		.innerJoin(rootFolders, eq(series.rootFolderId, rootFolders.id))
		.where(eq(series.id, seriesId))
		.get();
	if (!show) return;

	for (const file of files) {
		const numbers = file.episodeIds?.length
			? db
					.select({ number: episodes.episodeNumber })
					.from(episodes)
					.where(inArray(episodes.id, file.episodeIds))
					.all()
					.map((row) => row.number)
			: [];
		writeReleased({
			path: join(show.rootPath, show.path, file.relativePath),
			rootFolderId: show.rootFolderId,
			mediaType: 'tv',
			size: file.size,
			parsedTitle: show.title,
			parsedYear: show.year,
			parsedSeason: file.seasonNumber,
			parsedEpisode: numbers.length > 0 ? Math.min(...numbers) : null,
			suggestedMatches: [
				{ tmdbId: show.tmdbId, title: show.title, year: show.year ?? undefined, confidence: 1 }
			]
		});
	}
}
