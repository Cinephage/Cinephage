/**
 * Stream placeholders: the `.strm` written for "Stream + Download".
 *
 * A placeholder is a real library file row (so the player and media servers can
 * play it through the normal .strm route) marked `is_placeholder`, but it does
 * NOT set `has_file`. That keeps every "needs a file" query honest: missing /
 * upgrade searches keep running, the request is not fulfilled, and only the
 * real import flips `has_file` and retires the placeholder via replacement.ts.
 */
import { and, eq } from 'drizzle-orm';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from '#lib/server/db/index.js';
import {
	movies,
	movieFiles,
	series,
	episodes,
	episodeFiles,
	rootFolders
} from '#lib/server/db/schema.js';
import { getLibraryRelativePath } from '#lib/server/library/media-paths.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { deletePhysicalFile } from '#lib/server/downloadClients/import/FileTransfer.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import { getOwnerStreamingApiKey } from '#lib/server/auth/index.js';
import { getCinephageSettingsService } from '#lib/server/cinephage/settings/CinephageSettingsService.js';
import { createChildLogger } from '#lib/logging/index.js';
import { strmService } from './StrmService.js';
import { getStreamingBaseUrl, getStreamingIndexerSettings } from './settings.js';

const logger = createChildLogger({ module: 'StreamPlaceholders' });

/** Placeholder quality label: a stream has no intrinsic resolution until played. */
function placeholderQuality(): {
	resolution: string;
	source: string;
	codec: string;
} {
	return { resolution: 'unknown', source: 'Streaming', codec: 'HLS' };
}

/** The scope of episodes a series placeholder write or removal covers. */
export interface StreamPlaceholderScope {
	seasons?: number[];
	episodes?: Array<{ seasonNumber: number; episodeNumber: number }>;
	/** Every aired episode of the series. */
	all?: boolean;
}

export interface PlaceholderWriteResult {
	written: boolean;
	fileId?: string;
	filePath?: string;
	/** Number of files written (series) / 1 or 0 (movie). */
	count: number;
	reason?: string;
}

async function streamingBaseUrl(): Promise<string> {
	return getStreamingBaseUrl('http://localhost:5173');
}

/** True when a placeholder can actually be written (subsystem + key + streaming module). */
export async function isStreamPlaceholderAvailable(): Promise<boolean> {
	try {
		const [settings, remoteModule, apiKey] = await Promise.all([
			getStreamingIndexerSettings(),
			getCinephageSettingsService().getModuleConfig('remote-streaming'),
			getOwnerStreamingApiKey()
		]);
		return Boolean(settings?.baseUrl && remoteModule.enabled && apiKey);
	} catch {
		return false;
	}
}

function isAired(airDate: string | null | undefined): boolean {
	if (!airDate) return true;
	const time = new Date(airDate).getTime();
	return Number.isNaN(time) || time <= Date.now();
}

function episodeInScope(
	ep: { seasonNumber: number; episodeNumber: number },
	scope: StreamPlaceholderScope
): boolean {
	if (scope.all) return true;
	if ((scope.seasons ?? []).includes(ep.seasonNumber)) return true;
	return (scope.episodes ?? []).some(
		(e) => e.seasonNumber === ep.seasonNumber && e.episodeNumber === ep.episodeNumber
	);
}

/**
 * Write a stream .strm library row for a movie. Placeholder mode is the
 * temporary Stream + Download file (never sets has_file); permanent mode is the
 * Stream / Watch entry, which marks the movie available. No-op when a real file
 * already covers the movie (or, for a placeholder, any file at all).
 */
async function writeMovieStrm(
	movieId: string,
	mode: 'placeholder' | 'permanent'
): Promise<PlaceholderWriteResult> {
	const permanent = mode === 'permanent';
	const movie = await db.query.movies.findFirst({ where: eq(movies.id, movieId) });
	if (!movie) return { written: false, count: 0, reason: 'Movie not found' };
	if (!movie.rootFolderId) {
		return { written: false, count: 0, reason: 'Movie has no root folder configured' };
	}
	const rootFolder = await db.query.rootFolders.findFirst({
		where: eq(rootFolders.id, movie.rootFolderId)
	});
	if (!rootFolder) return { written: false, count: 0, reason: 'Root folder not found' };

	const existing = await db
		.select({ id: movieFiles.id, isPlaceholder: movieFiles.isPlaceholder })
		.from(movieFiles)
		.where(eq(movieFiles.movieId, movieId));
	if (existing.length > 0) {
		const placeholders = existing.filter((file) => file.isPlaceholder);
		if (permanent) {
			// A permanent Stream/Watch entry upgrades an existing Stream+Download
			// placeholder in place: the .strm already points at the play route,
			// so flipping is_placeholder is all that was missing (has_file never
			// flipped and the row stayed invisible as a real file).
			if (placeholders.length > 0) {
				for (const file of placeholders) {
					await db
						.update(movieFiles)
						.set({ isPlaceholder: false })
						.where(eq(movieFiles.id, file.id));
				}
				await db.update(movies).set({ hasFile: true }).where(eq(movies.id, movieId));
				libraryMediaEvents.emitMovieUpdated(movieId);
				logger.info(
					{ movieId, upgraded: placeholders.length },
					'[StreamPlaceholders] Movie placeholders upgraded to permanent stream files'
				);
				return {
					written: true,
					fileId: placeholders[0].id,
					count: placeholders.length
				};
			}
			return {
				written: false,
				count: 0,
				fileId: existing[0].id,
				reason: 'Movie already has a file'
			};
		}
		if (placeholders.length > 0) {
			return { written: false, count: 0, reason: 'Placeholder already exists' };
		}
		return { written: false, count: 0, reason: 'Movie already has a file' };
	}

	const baseUrl = await streamingBaseUrl();
	const result = await strmService.createStrmFile({
		mediaType: 'movie',
		tmdbId: String(movie.tmdbId),
		movieId,
		baseUrl
	});
	if (!result.success || !result.filePath) {
		return { written: false, count: 0, reason: result.error ?? 'Could not write .strm file' };
	}

	const stats = statSync(result.filePath);
	const relativePath = getLibraryRelativePath(rootFolder.path, movie.path, result.filePath);
	const fileId = randomUUID();
	await db.insert(movieFiles).values({
		id: fileId,
		movieId,
		relativePath,
		size: stats.size,
		dateAdded: new Date().toISOString(),
		releaseGroup: 'Streaming',
		quality: placeholderQuality(),
		isPlaceholder: !permanent
	});
	if (permanent) {
		await db.update(movies).set({ hasFile: true }).where(eq(movies.id, movieId));
	}
	libraryMediaEvents.emitMovieUpdated(movieId);
	logger.info(
		{ movieId, fileId, relativePath, mode },
		'[StreamPlaceholders] Movie stream file written'
	);
	return { written: true, fileId, filePath: result.filePath, count: 1 };
}

/** Temporary Stream + Download placeholder for a movie. */
export async function createMoviePlaceholder(movieId: string): Promise<PlaceholderWriteResult> {
	return writeMovieStrm(movieId, 'placeholder');
}

/** Permanent Stream / Watch `.strm` for a movie; sets the movie's hasFile. */
export async function createMovieStreamFile(movieId: string): Promise<PlaceholderWriteResult> {
	return writeMovieStrm(movieId, 'permanent');
}

/**
 * Write stream .strm files for every aired episode in scope that has no file
 * yet. Placeholder mode marks rows is_placeholder (never sets has_file);
 * permanent mode marks the covered episodes available.
 */
async function writeEpisodeStrms(
	seriesId: string,
	scope: StreamPlaceholderScope,
	mode: 'placeholder' | 'permanent'
): Promise<PlaceholderWriteResult> {
	const permanent = mode === 'permanent';
	const show = await db.query.series.findFirst({ where: eq(series.id, seriesId) });
	if (!show) return { written: false, count: 0, reason: 'Series not found' };
	if (!show.rootFolderId) {
		return { written: false, count: 0, reason: 'Series has no root folder configured' };
	}
	const rootFolder = await db.query.rootFolders.findFirst({
		where: eq(rootFolders.id, show.rootFolderId)
	});
	if (!rootFolder) return { written: false, count: 0, reason: 'Root folder not found' };

	const episodeRows = await db
		.select({
			id: episodes.id,
			seasonNumber: episodes.seasonNumber,
			episodeNumber: episodes.episodeNumber,
			airDate: episodes.airDate
		})
		.from(episodes)
		.where(eq(episodes.seriesId, seriesId));

	const existingFiles = await db
		.select({
			id: episodeFiles.id,
			episodeIds: episodeFiles.episodeIds,
			isPlaceholder: episodeFiles.isPlaceholder
		})
		.from(episodeFiles)
		.where(eq(episodeFiles.seriesId, seriesId));
	const covered = new Set<string>();
	const placeholderByEpisode = new Map<string, string[]>();
	for (const file of existingFiles) {
		const ids = (file.episodeIds as string[] | null) ?? [];
		if (file.isPlaceholder) {
			for (const id of ids) {
				const list = placeholderByEpisode.get(id) ?? [];
				list.push(file.id);
				placeholderByEpisode.set(id, list);
			}
		} else {
			for (const id of ids) covered.add(id);
		}
	}

	const wanted = episodeRows
		.filter((ep) => episodeInScope(ep, scope) && isAired(ep.airDate) && !covered.has(ep.id))
		.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);

	// Permanent mode upgrades an existing Stream+Download placeholder for an
	// episode instead of skipping it as "covered": the .strm already points at
	// the play route, only the row's is_placeholder and the episode's hasFile
	// were never flipped.
	const upgrades: Array<{ fileIds: string[]; episodeId: string }> = [];
	const toWrite = permanent
		? wanted.filter((ep) => {
				const placeholders = placeholderByEpisode.get(ep.id);
				if (placeholders && placeholders.length > 0) {
					upgrades.push({ fileIds: placeholders, episodeId: ep.id });
					return false;
				}
				return true;
			})
		: wanted;

	if (toWrite.length === 0 && upgrades.length === 0) {
		return { written: false, count: 0, reason: 'Nothing to write' };
	}

	for (const upgrade of upgrades) {
		for (const fileId of upgrade.fileIds) {
			await db
				.update(episodeFiles)
				.set({ isPlaceholder: false })
				.where(eq(episodeFiles.id, fileId));
		}
		await db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, upgrade.episodeId));
	}
	if (upgrades.length > 0) {
		libraryMediaEvents.emitSeriesUpdated(seriesId);
		logger.info(
			{ seriesId, upgraded: upgrades.length },
			'[StreamPlaceholders] Episode placeholders upgraded to permanent stream files'
		);
	}

	const baseUrl = await streamingBaseUrl();
	const written: Array<{ fileId: string; filePath: string; episodeId: string }> = [];
	let lastReason: string | undefined;

	for (const ep of toWrite) {
		const result = await strmService.createStrmFile({
			mediaType: 'tv',
			tmdbId: String(show.tmdbId),
			seriesId,
			season: ep.seasonNumber,
			episode: ep.episodeNumber,
			baseUrl
		});
		if (!result.success || !result.filePath) {
			lastReason = result.error ?? 'Could not write .strm file';
			logger.warn(
				{ seriesId, season: ep.seasonNumber, episode: ep.episodeNumber, error: lastReason },
				'[StreamPlaceholders] Episode stream file skipped'
			);
			continue;
		}
		const relativePath = getLibraryRelativePath(rootFolder.path, show.path, result.filePath);
		const samePath = await db
			.select({ id: episodeFiles.id })
			.from(episodeFiles)
			.where(and(eq(episodeFiles.seriesId, seriesId), eq(episodeFiles.relativePath, relativePath)))
			.limit(1);
		if (samePath.length > 0) continue;

		const stats = statSync(result.filePath);
		const fileId = randomUUID();
		await db.insert(episodeFiles).values({
			id: fileId,
			seriesId,
			seasonNumber: ep.seasonNumber,
			episodeIds: [ep.id],
			relativePath,
			size: stats.size,
			dateAdded: new Date().toISOString(),
			releaseGroup: 'Streaming',
			releaseType: 'singleEpisode',
			quality: placeholderQuality(),
			isPlaceholder: !permanent
		});
		written.push({ fileId, filePath: result.filePath, episodeId: ep.id });
	}

	if (written.length > 0) {
		if (permanent) {
			for (const entry of written) {
				await db.update(episodes).set({ hasFile: true }).where(eq(episodes.id, entry.episodeId));
			}
		}
		libraryMediaEvents.emitSeriesUpdated(seriesId);
		logger.info(
			{ seriesId, files: written.length, requested: wanted.length, mode },
			'[StreamPlaceholders] Series stream files written'
		);
	}
	const upgradedCount = upgrades.reduce((sum, upgrade) => sum + upgrade.fileIds.length, 0);
	return {
		written: written.length > 0 || upgradedCount > 0,
		count: written.length + upgradedCount,
		fileId: written[0]?.fileId ?? upgrades[0]?.fileIds[0],
		filePath: written[0]?.filePath,
		reason:
			written.length === 0 && upgradedCount === 0
				? (lastReason ?? 'Could not write .strm files')
				: undefined
	};
}

/** Temporary Stream + Download placeholders for a series scope. */
export async function createEpisodePlaceholders(
	seriesId: string,
	scope: StreamPlaceholderScope
): Promise<PlaceholderWriteResult> {
	return writeEpisodeStrms(seriesId, scope, 'placeholder');
}

/** Permanent Stream / Watch `.strm` files for a series scope; sets episodes' hasFile. */
export async function createEpisodeStreamFiles(
	seriesId: string,
	scope: StreamPlaceholderScope
): Promise<PlaceholderWriteResult> {
	return writeEpisodeStrms(seriesId, scope, 'permanent');
}

/** Remove placeholder rows + files for a movie (never touches real files). */
export async function removeMoviePlaceholders(movieId: string): Promise<number> {
	const movie = await db.query.movies.findFirst({ where: eq(movies.id, movieId) });
	if (!movie || !movie.rootFolderId) return 0;
	const rootFolder = await db.query.rootFolders.findFirst({
		where: eq(rootFolders.id, movie.rootFolderId)
	});
	if (!rootFolder) return 0;
	const placeholders = await db
		.select()
		.from(movieFiles)
		.where(and(eq(movieFiles.movieId, movieId), eq(movieFiles.isPlaceholder, true)));
	if (placeholders.length === 0) return 0;

	const { recycleEnabled } = await getFileManagementSettings();
	let removed = 0;
	for (const file of placeholders) {
		const filePath = join(rootFolder.path, movie.path, file.relativePath);
		try {
			await deletePhysicalFile(filePath, recycleEnabled, rootFolder.path);
		} catch (error) {
			logger.warn(
				{ movieId, fileId: file.id, error: error instanceof Error ? error.message : String(error) },
				'[StreamPlaceholders] Failed to delete placeholder file; keeping row'
			);
			continue;
		}
		await db.delete(movieFiles).where(eq(movieFiles.id, file.id));
		removed++;
	}

	if (removed > 0) {
		const remaining = await db
			.select({ id: movieFiles.id })
			.from(movieFiles)
			.where(eq(movieFiles.movieId, movieId));
		await db
			.update(movies)
			.set({ hasFile: remaining.length > 0 })
			.where(eq(movies.id, movieId));
		libraryMediaEvents.emitMovieUpdated(movieId);
	}
	return removed;
}

/** Remove placeholder rows + files for a series scope (never touches real files). */
export async function removeEpisodePlaceholders(
	seriesId: string,
	scope?: StreamPlaceholderScope
): Promise<number> {
	const show = await db.query.series.findFirst({ where: eq(series.id, seriesId) });
	if (!show || !show.rootFolderId) return 0;
	const rootFolder = await db.query.rootFolders.findFirst({
		where: eq(rootFolders.id, show.rootFolderId)
	});
	if (!rootFolder) return 0;

	const placeholderRows = await db
		.select()
		.from(episodeFiles)
		.where(and(eq(episodeFiles.seriesId, seriesId), eq(episodeFiles.isPlaceholder, true)));
	if (placeholderRows.length === 0) return 0;

	let scopedEpisodeIds: Set<string> | null = null;
	if (
		scope &&
		!scope.all &&
		((scope.seasons?.length ?? 0) > 0 || (scope.episodes?.length ?? 0) > 0)
	) {
		const eps = await db
			.select({
				id: episodes.id,
				seasonNumber: episodes.seasonNumber,
				episodeNumber: episodes.episodeNumber
			})
			.from(episodes)
			.where(eq(episodes.seriesId, seriesId));
		scopedEpisodeIds = new Set(eps.filter((ep) => episodeInScope(ep, scope!)).map((ep) => ep.id));
	}

	const targets = placeholderRows.filter((file) => {
		if (!scopedEpisodeIds) return true;
		return ((file.episodeIds as string[] | null) ?? []).some((id) => scopedEpisodeIds!.has(id));
	});
	if (targets.length === 0) return 0;

	const { recycleEnabled } = await getFileManagementSettings();
	const affectedEpisodeIds = new Set<string>();
	let removed = 0;
	for (const file of targets) {
		const filePath = join(rootFolder.path, show.path, file.relativePath);
		try {
			await deletePhysicalFile(filePath, recycleEnabled, rootFolder.path);
		} catch (error) {
			logger.warn(
				{
					seriesId,
					fileId: file.id,
					error: error instanceof Error ? error.message : String(error)
				},
				'[StreamPlaceholders] Failed to delete placeholder file; keeping row'
			);
			continue;
		}
		await db.delete(episodeFiles).where(eq(episodeFiles.id, file.id));
		for (const id of (file.episodeIds as string[] | null) ?? []) affectedEpisodeIds.add(id);
		removed++;
	}

	if (removed > 0) {
		const remaining = await db
			.select({ episodeIds: episodeFiles.episodeIds })
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		const stillCovered = new Set<string>();
		for (const file of remaining) {
			for (const id of (file.episodeIds as string[] | null) ?? []) stillCovered.add(id);
		}
		for (const episodeId of affectedEpisodeIds) {
			await db
				.update(episodes)
				.set({ hasFile: stillCovered.has(episodeId) })
				.where(eq(episodes.id, episodeId));
		}
		libraryMediaEvents.emitSeriesUpdated(seriesId);
	}
	return removed;
}
