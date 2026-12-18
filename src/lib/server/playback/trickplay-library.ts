/**
 * Library-wide trickplay backfill for the scheduled task. Resumable by
 * design: `TrickplayService.generate` skips a file whose manifest already
 * matches the current source and settings, so a rerun only builds what is
 * missing or stale.
 */

import { and, eq, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, movies, movieFiles, rootFolders, series } from '#lib/server/db/schema.js';
import {
	isStreamShortcut,
	resolveLocalLibraryFile
} from '#lib/server/library/local-file-resolver.js';
import { getTrickplayService, type TrickplayService } from './trickplay.js';

export interface TrickplayLibraryResult {
	success: boolean;
	total: number;
	generated: number;
	skipped: number;
	failed: number;
	errors: Array<{ kind: 'movie' | 'episode'; fileId: string; error: string }>;
}

export async function generateLibraryTrickplay(
	options: {
		force?: boolean;
		limit?: number;
		service?: TrickplayService;
		/** Called before each file so a scheduled run can honour cancellation. */
		checkCancelled?: () => void;
	} = {}
): Promise<TrickplayLibraryResult> {
	const service = options.service ?? getTrickplayService();
	const result: TrickplayLibraryResult = {
		success: true,
		total: 0,
		generated: 0,
		skipped: 0,
		failed: 0,
		errors: []
	};

	const nonStreamMovie = sql`lower(${movieFiles.relativePath}) not like '%.strm'`;
	const nonStreamEpisode = sql`lower(${episodeFiles.relativePath}) not like '%.strm'`;

	const movieRows = await db
		.select({ id: movieFiles.id })
		.from(movieFiles)
		.innerJoin(movies, eq(movieFiles.movieId, movies.id))
		.innerJoin(rootFolders, eq(movies.rootFolderId, rootFolders.id))
		.where(and(nonStreamMovie, eq(movieFiles.isPlaceholder, false)));
	const episodeRows = await db
		.select({ id: episodeFiles.id })
		.from(episodeFiles)
		.innerJoin(series, eq(episodeFiles.seriesId, series.id))
		.innerJoin(rootFolders, eq(series.rootFolderId, rootFolders.id))
		.where(and(nonStreamEpisode, eq(episodeFiles.isPlaceholder, false)));

	const targets: Array<{ kind: 'movie' | 'episode'; fileId: string }> = [
		...movieRows.map((row) => ({ kind: 'movie' as const, fileId: row.id })),
		...episodeRows.map((row) => ({ kind: 'episode' as const, fileId: row.id }))
	];
	const limited = options.limit && options.limit > 0 ? targets.slice(0, options.limit) : targets;

	for (const target of limited) {
		options.checkCancelled?.();
		result.total += 1;
		const file = await resolveLocalLibraryFile(target.kind, target.fileId);
		if (!file || isStreamShortcut(file)) {
			result.skipped += 1;
			continue;
		}
		const outcome = await service.generate(file, { force: options.force });
		if (outcome.status === 'ready') {
			result.generated += 1;
		} else if (outcome.status === 'skipped' || outcome.status === 'disabled') {
			result.skipped += 1;
		} else {
			result.failed += 1;
			result.errors.push({
				kind: target.kind,
				fileId: target.fileId,
				error: outcome.error ?? 'Trickplay generation failed'
			});
		}
	}

	return result;
}
