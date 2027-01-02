/** A release that a delay profile holds back, as the interface shows it. */
export interface HeldRelease {
	id: string;
	title: string;
	movieId: string | null;
	seriesId: string | null;
	/** The movie or series it is for. */
	mediaTitle: string | null;
	score: number;
	size: number | null;
	protocol: string;
	resolution: string | null;
	indexerName: string | null;
	/** When its wait is over. */
	processAt: string;
}
