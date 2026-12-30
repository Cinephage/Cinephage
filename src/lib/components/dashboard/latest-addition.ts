import type { RecentlyAddedData } from '#lib/types/dashboard.js';

export interface LatestTitle {
	kind: 'movie' | 'tv';
	id: string;
	title: string;
	year: number | null;
	backdropPath: string;
	/** Minutes; only a movie has one length. */
	runtime: number | null;
	genres: string[];
}

/** The last movie or series added that has a wide picture to show, or null. */
export function latestAddition({ movies, series }: RecentlyAddedData): LatestTitle | null {
	const titles = [
		...movies.map((movie) => ({ ...movie, kind: 'movie' as const })),
		...series.map((show) => ({ ...show, kind: 'tv' as const, runtime: null }))
	];
	let latest: (typeof titles)[number] | null = null;
	for (const title of titles) {
		if (title.backdropPath && (!latest || (title.added ?? '') > (latest.added ?? '')))
			latest = title;
	}
	if (!latest?.backdropPath) return null;
	const { kind, id, title, year, backdropPath, runtime, genres } = latest;
	return { kind, id, title, year, backdropPath, runtime, genres: genres ?? [] };
}
