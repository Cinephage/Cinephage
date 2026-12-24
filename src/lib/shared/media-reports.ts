/** What someone can say is wrong with a title they watched or listened to. */
export const MEDIA_REPORT_KINDS = [
	'audio',
	'subtitles',
	'video',
	'wrong_content',
	'playback',
	'other'
] as const;
export type MediaReportKind = (typeof MEDIA_REPORT_KINDS)[number];

export type MediaReportStatus = 'open' | 'resolved' | 'dismissed';

export interface MediaReport {
	id: string;
	mediaType: 'movie' | 'series' | 'album';
	/** Id of the movie, series or album in the library. */
	mediaId: string;
	title: string;
	year: number | null;
	posterPath: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	kind: MediaReportKind;
	message: string | null;
	status: MediaReportStatus;
	/** What the admin wrote back when closing it. */
	answer: string | null;
	reportedBy: string;
	reportedByName: string | null;
	createdAt: string;
	closedAt: string | null;
}
