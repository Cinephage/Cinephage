/**
 * Radarr/Sonarr-compatible `history` response.
 *
 * Field set confirmed against HistoryResourcePagingResource / HistoryResource
 * in Radarr/Sonarr's actual openapi.json, backed by Cinephage's own
 * `download_history` table.
 *
 * Real Radarr/Sonarr history is a full event timeline (grabbed, then
 * imported/failed/rejected as a separate record over time for the same
 * download) - each `download_history` row already carries the timestamps
 * for every stage (`grabbedAt`/`completedAt`/`importedAt`/`createdAt`), the
 * same columns the Activity page's own timeline view is built from (see
 * `buildHistoryTimeline` in `activity-transformers.ts`), so this reuses that
 * helper to emit one HistoryResource per timeline event instead of
 * flattening a download down to a single final-outcome row.
 *
 * Like real Sonarr, an event of a download with several episodes is one
 * record per episode, and an import one record per file and episode.
 */

import { inArray, isNotNull } from 'drizzle-orm';
import { error } from '@sveltejs/kit';
import { redactUrl } from '#lib/server/utils/urlSecurity.js';
import { db } from '#lib/server/db/index.js';
import { downloadHistory, episodeFiles, type DownloadHistoryFile } from '#lib/server/db/schema.js';
import { buildHistoryTimeline } from '#lib/server/activity/activity-transformers.js';
import type { ActivityEventType } from '#lib/types/activity.js';
import { getOrAssignArrIds } from './ArrIdMappingService.js';
import { absoluteFilePath, loadSeriesFolders } from './mediaFolders.js';
import type { ArrAppName } from './systemStatus.js';

type HistoryRow = typeof downloadHistory.$inferSelect;
/** `sourcePath` and `fileId` are unknown for some imports from before they were recorded. */
type ImportedFile = Pick<DownloadHistoryFile, 'destPath' | 'episodeIds'> &
	Partial<DownloadHistoryFile>;

// Cinephage's per-event ActivityEventType (the same set the Activity page's
// timeline renders) -> Radarr's MovieHistoryEventType / Sonarr's
// EpisodeHistoryEventType. Both enums are structurally the same shape
// (grabbed | *FolderImported | downloadFailed | *FileDeleted | *FileRenamed
// | downloadIgnored | unknown), just with movie/episode-prefixed variants -
// a single map works for both personas. 'completed' has no real arr
// equivalent (a real client never sees a separate "download finished, not
// yet imported" history entry) so it's intentionally left unmapped/skipped.
const EVENT_TYPE_MAP: Partial<Record<ActivityEventType, string>> = {
	grabbed: 'grabbed',
	imported: 'downloadFolderImported',
	failed: 'downloadFailed',
	rejected: 'downloadIgnored'
};

// The `eventType` filter arrives as the number behind the enum name.
const EVENT_TYPE_NUMBERS: Record<ArrAppName, Record<string, string>> = {
	Radarr: { 1: 'grabbed', 3: 'downloadFolderImported', 4: 'downloadFailed', 9: 'downloadIgnored' },
	Sonarr: { 1: 'grabbed', 3: 'downloadFolderImported', 4: 'downloadFailed', 7: 'downloadIgnored' }
};

interface HistoryQueryOptions {
	page: number;
	pageSize: number;
	sortKey: string | null;
	sortDirection: string;
	downloadId?: string | null;
	/** Numbers or names of the event types. */
	eventTypes?: string[];
	/** Surrogate movie ids (Radarr) or series ids (Sonarr). */
	mediaIds?: number[];
	episodeId?: number;
}

/** The query of `GET history`. A filter that is not a number is an error, never ignored. */
export function parseHistoryQuery(appName: ArrAppName, url: URL): HistoryQueryOptions {
	const { searchParams } = url;
	const readIds = (name: string) =>
		searchParams.getAll(name).map((value) => {
			const id = Number(value);
			if (value.trim() === '' || !Number.isInteger(id)) error(400, `Invalid ${name}`);
			return id;
		});
	return {
		page: Number.parseInt(searchParams.get('page') ?? '1', 10) || 1,
		pageSize: Number.parseInt(searchParams.get('pageSize') ?? '10', 10) || 10,
		sortKey: searchParams.get('sortKey'),
		sortDirection: searchParams.get('sortDirection') ?? 'default',
		downloadId: searchParams.get('downloadId'),
		eventTypes: searchParams.getAll('eventType').filter(Boolean),
		mediaIds: readIds(appName === 'Radarr' ? 'movieIds' : 'seriesIds'),
		episodeId: appName === 'Sonarr' ? readIds('episodeId')[0] : undefined
	};
}

/**
 * The files each imported row put in the library. A row from before
 * `imported_files` existed yields what its other columns still tell.
 */
export async function loadImportedFiles(rows: HistoryRow[]): Promise<Map<string, ImportedFile[]>> {
	const imported = rows.filter((row) => row.status === 'imported');
	const legacyFileIds = imported.flatMap((row) =>
		row.importedFiles || row.movieId ? [] : (row.episodeFileIds ?? [])
	);
	const files = legacyFileIds.length
		? await db
				.select()
				.from(episodeFiles)
				.where(inArray(episodeFiles.id, [...new Set(legacyFileIds)]))
		: [];
	const fileById = new Map(files.map((file) => [file.id, file]));
	const folders = await loadSeriesFolders([...new Set(files.map((file) => file.seriesId))]);

	const result = new Map<string, ImportedFile[]>();
	for (const row of imported) {
		if (row.importedFiles) {
			result.set(row.id, row.importedFiles);
			continue;
		}
		const destPath = row.importedPath ?? '';
		if (row.movieId) {
			result.set(row.id, [{ destPath, fileId: row.movieFileId ?? undefined }]);
			continue;
		}
		// The path of a pack is only its series folder, so its files are named by
		// where they are now.
		const fileIds = row.episodeFileIds ?? [];
		const known: ImportedFile[] = fileIds.flatMap((id) => {
			const file = fileById.get(id);
			if (!file) return [];
			const path = absoluteFilePath(folders.get(file.seriesId), file.relativePath);
			return [
				{
					destPath: fileIds.length === 1 && destPath ? destPath : path,
					fileId: id,
					episodeIds: file.episodeIds ?? undefined
				}
			];
		});
		// A file deleted since then took its episodes along, but not the fact that
		// they were imported: what no remaining file covers belongs to the gone ones.
		const gone = fileIds.filter((id) => !fileById.has(id));
		const covered = new Set(known.flatMap((file) => file.episodeIds ?? []));
		const uncovered = (row.episodeIds ?? []).filter((id) => !covered.has(id));
		if (known.length === 0 || (gone.length > 0 && uncovered.length > 0)) {
			known.push({
				destPath,
				fileId: gone.length === 1 ? gone[0] : undefined,
				episodeIds: uncovered.length > 0 ? uncovered : undefined
			});
		}
		result.set(row.id, known);
	}
	return result;
}

/** The episodes a row is about: those it was grabbed for, or else those it delivered. */
export function episodeIdsOf(row: HistoryRow, files: ImportedFile[] = []): string[] {
	if (row.episodeIds?.length) return row.episodeIds;
	return [...new Set(files.flatMap((file) => file.episodeIds ?? []))];
}

export async function buildHistory(appName: ArrAppName, options: HistoryQueryOptions) {
	const isRadarr = appName === 'Radarr';
	const scoped = await db
		.select()
		.from(downloadHistory)
		.where(isNotNull(isRadarr ? downloadHistory.movieId : downloadHistory.seriesId));
	const importedFiles = await loadImportedFiles(scoped);

	// Each row can expand into several history records - one per timeline
	// event that has a real arr equivalent - so this is a flatMap, not a map.
	const events = scoped.flatMap((row) => {
		const files = importedFiles.get(row.id) ?? [];
		const perEpisode = (ids: string[] = []) => (!isRadarr && ids.length > 0 ? ids : [undefined]);
		return buildHistoryTimeline(row)
			.filter((event) => event.type in EVENT_TYPE_MAP)
			.flatMap((event) => {
				const parts: { episodeId?: string; file?: ImportedFile }[] =
					event.type === 'imported'
						? files.flatMap((file) =>
								perEpisode(file.episodeIds).map((episodeId) => ({ episodeId, file }))
							)
						: perEpisode(episodeIdsOf(row, files)).map((episodeId) => ({ episodeId }));
				return parts.map(({ episodeId, file }) => ({
					row,
					event,
					episodeId,
					file,
					// The row id comes first: historyWrite.ts reads it back.
					key: [row.id, event.type, ...(episodeId ? [episodeId, file?.fileId ?? ''] : [])]
						.filter(Boolean)
						.join(':')
				}));
			});
	});
	// Oldest first, over the whole history and before any filter: clients take a
	// larger id for a later event, and ids are handed out in this order.
	events.sort(
		(a, b) => new Date(a.event.timestamp).getTime() - new Date(b.event.timestamp).getTime()
	);
	const historyArrIds = await getOrAssignArrIds(
		'history',
		events.map((event) => event.key)
	);
	const mediaIdOf = (row: HistoryRow) => (isRadarr ? row.movieId : row.seriesId) ?? '';
	const mediaArrIds = await getOrAssignArrIds(isRadarr ? 'movie' : 'series', scoped.map(mediaIdOf));
	const episodeArrIds = await getOrAssignArrIds(
		'episode',
		events.flatMap((event) => event.episodeId ?? [])
	);
	const fileArrIds = await getOrAssignArrIds(
		isRadarr ? 'movieFile' : 'episodeFile',
		events.flatMap((event) => event.file?.fileId ?? [])
	);

	// A client asks for the id it was shown, so the filter compares with that one.
	const shownDownloadId = (row: HistoryRow) => row.downloadId && redactUrl(row.downloadId);
	const downloadId = options.downloadId?.toLowerCase();
	const eventTypes = options.eventTypes?.map((type) =>
		(EVENT_TYPE_NUMBERS[appName][type] ?? type).toLowerCase()
	);
	const matching = events
		.filter(
			({ row, event, episodeId }) =>
				(!downloadId || shownDownloadId(row)?.toLowerCase() === downloadId) &&
				(!eventTypes?.length ||
					eventTypes.includes(EVENT_TYPE_MAP[event.type]?.toLowerCase() ?? '')) &&
				(!options.mediaIds?.length ||
					options.mediaIds.includes(mediaArrIds.get(mediaIdOf(row)) ?? 0)) &&
				(options.episodeId === undefined ||
					episodeArrIds.get(episodeId ?? '') === options.episodeId)
		)
		.reverse();

	const totalRecords = matching.length;
	const page = Math.max(1, options.page);
	const pageSize = Math.max(1, options.pageSize);
	const records = matching
		.slice((page - 1) * pageSize, page * pageSize)
		.map(({ row, event, episodeId, file, key }) => {
			const resolution = row.quality?.resolution
				? Number.parseInt(row.quality.resolution, 10) || 0
				: 0;
			// HistoryResource.movieId/seriesId/episodeId aren't marked nullable in
			// the real spec at all - default to 0 rather than null (see queue.ts
			// for the confirmed real-world crash this pattern causes).
			const mediaArrId = mediaArrIds.get(mediaIdOf(row)) ?? 0;
			const fileArrId = fileArrIds.get(file?.fileId ?? '');
			const record: Record<string, unknown> = {
				id: historyArrIds.get(key),
				sourceTitle: row.title,
				quality: {
					quality: { id: 1, name: row.quality?.resolution ?? 'Unknown', resolution },
					revision: { version: 1, real: 0, isRepack: false }
				},
				customFormatScore: 0,
				qualityCutoffNotMet: false,
				date: event.timestamp,
				downloadId: shownDownloadId(row),
				eventType: EVENT_TYPE_MAP[event.type],
				// Real `data` is a string map, so the file id is a string as well.
				data: {
					...(event.details ? { message: event.details } : {}),
					...(file?.sourcePath ? { droppedPath: file.sourcePath } : {}),
					...(file?.destPath ? { importedPath: file.destPath } : {}),
					...(fileArrId !== undefined ? { fileId: String(fileArrId) } : {})
				}
			};
			if (isRadarr) {
				record.movieId = mediaArrId;
			} else {
				record.seriesId = mediaArrId;
				record.episodeId = episodeArrIds.get(episodeId ?? '') ?? 0;
			}
			return record;
		});

	return {
		page,
		pageSize,
		sortKey: options.sortKey,
		sortDirection: options.sortDirection,
		totalRecords,
		records
	};
}
