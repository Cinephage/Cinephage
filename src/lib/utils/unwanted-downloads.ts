import type { QueueStatus } from '#lib/types/queue.js';

/** Not finished: once complete, a download is imported or seeds what it brought. */
const IN_PROGRESS_STATUSES: ReadonlySet<string> = new Set<QueueStatus>([
	'queued',
	'downloading',
	'stalled',
	'awaiting',
	'paused'
]);

export interface QueuedDownloadInfo {
	id: string;
	title: string;
	status: string;
	episodeIds?: string[] | null;
}

export function downloadsInProgress<T extends QueuedDownloadInfo>(items: readonly T[]): T[] {
	return items.filter((item) => IN_PROGRESS_STATUSES.has(item.status));
}

/**
 * The downloads that nobody wants any more now that some episodes were switched
 * off. A pack is still wanted for the sake of one monitored episode.
 */
export function downloadsOfUnmonitored<T extends QueuedDownloadInfo>(
	items: readonly T[],
	switchedOff: ReadonlySet<string>,
	isMonitored: (episodeId: string) => boolean
): T[] {
	return downloadsInProgress(items).filter((item) => {
		const ids = item.episodeIds ?? [];
		return ids.some((id) => switchedOff.has(id)) && !ids.some(isMonitored);
	});
}
