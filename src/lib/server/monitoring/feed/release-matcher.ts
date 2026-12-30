/**
 * Which monitored movies and series a release of the feed is for.
 *
 * Nobody asked for these releases, so a near miss is far more likely than in the
 * results of a search. Only an ID or exactly one of the known titles counts, and
 * neither does when an ID of the release says otherwise.
 *
 * TMDB numbers movies and series apart, so the same number can be one of each.
 * Where the indexer takes a release for the other kind than its name says, its
 * TMDB ID counts for nothing among the IDs. A match by the title alone is still
 * not taken against it.
 *
 * Without an ID, a movie is told from its remake by the year. A series is not:
 * its releases rarely name the first year, and a later one can be that of the
 * season. A release of a series with the title of a monitored one is then taken
 * for that one, as in a search.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { alternateTitles, movies, series } from '#lib/server/db/schema.js';
import { parseRelease } from '#lib/server/indexers/parser/index.js';
import {
	isMovieCategory,
	isTvCategory,
	type ReleaseResult
} from '#lib/server/indexers/types/index.js';
import {
	matchReleaseToTarget,
	normalizeIdentityTitle
} from '#lib/server/releases/release-identity.js';

export type MatchedMedia = { type: 'movie' | 'series'; ids: string[] };

interface MonitoredItem {
	id: string;
	title: string;
	originalTitle: string | null;
	year: number | null;
	tmdbId: number | null;
	tvdbId?: number | null;
	imdbId: string | null;
}

interface IndexedItem {
	id: string;
	year?: number;
	titles: string[];
	externalIds: ExternalIds;
}

/** The IDs of an item or a release, by the site they are from. */
type ExternalIds = Map<string, string>;

/** The monitored items of one kind, by everything a release can name them with. */
class MediaIndex {
	private readonly byTitle = new Map<string, Set<IndexedItem>>();
	private readonly byExternalId = new Map<string, Set<IndexedItem>>();

	constructor(items: MonitoredItem[], alternates: Map<string, string[]>) {
		for (const item of items) {
			const titles = [item.title, item.originalTitle, ...(alternates.get(item.id) ?? [])].filter(
				(title) => title !== null
			);
			const ids = externalIds(item);
			const entry: IndexedItem = {
				id: item.id,
				year: item.year ?? undefined,
				titles,
				externalIds: ids
			};
			for (const title of titles) add(this.byTitle, normalizeIdentityTitle(title), entry);
			for (const [site, id] of ids) add(this.byExternalId, `${site}:${id}`, entry);
		}
	}

	/**
	 * The items that every ID which names an item at all names: none when the IDs
	 * name different items, undefined when they name nobody.
	 */
	findByExternalId(ids: ExternalIds): IndexedItem[] | undefined {
		const named: Set<IndexedItem>[] = [];
		for (const [site, id] of ids) {
			const items = this.byExternalId.get(`${site}:${id}`);
			if (items) named.push(items);
		}
		const [first, ...others] = named;
		return first && [...first].filter((item) => others.every((items) => items.has(item)));
	}

	findByTitle(title: string): IndexedItem[] {
		// Like matchReleaseToTarget: some releases join two titles with a slash.
		return lookUp(this.byTitle, [title, ...title.split('/')].map(normalizeIdentityTitle));
	}
}

function add(map: Map<string, Set<IndexedItem>>, key: string, item: IndexedItem) {
	// Nothing is left of a title without letters and digits.
	if (key === '') return;
	const items = map.get(key);
	if (items) items.add(item);
	else map.set(key, new Set([item]));
}

function lookUp(map: Map<string, Set<IndexedItem>>, keys: string[]): IndexedItem[] {
	return [...new Set(keys.flatMap((key) => [...(map.get(key) ?? [])]))];
}

function externalIds(item: {
	tmdbId?: number | null;
	tvdbId?: number | null;
	imdbId?: string | null;
}): ExternalIds {
	const ids: ExternalIds = new Map();
	if (item.tmdbId) ids.set('tmdb', String(item.tmdbId));
	if (item.tvdbId) ids.set('tvdb', String(item.tvdbId));
	// Written with and without "tt" and zeros in front; only zeros mean no ID.
	const imdbNumber = /^(?:tt)?0*([1-9]\d*)$/i.exec(item.imdbId ?? '')?.[1];
	if (imdbNumber) ids.set('imdb', imdbNumber);
	return ids;
}

/** Both name an ID of the same site, but not the same one. */
function contradict(a: ExternalIds, b: ExternalIds): boolean {
	return [...a].some(([site, id]) => b.has(site) && b.get(site) !== id);
}

/**
 * Whether the indexer takes the release for the other kind than its name says.
 * One with a season or episode: when it is filed under movies only. One without,
 * as a pack of a whole series can be: when it is not filed under movies, and is
 * filed under TV or has a TVDB ID.
 */
function isFiledAsOtherKind(release: ReleaseResult, type: MatchedMedia['type']): boolean {
	const categories = release.categories ?? [];
	const asMovie = categories.some(isMovieCategory);
	const asSeries = categories.some(isTvCategory);
	if (type === 'series') return asMovie && !asSeries;
	return !asMovie && (asSeries || Boolean(release.tvdbId));
}

export class ReleaseMatcher {
	private constructor(
		private readonly movies: MediaIndex,
		private readonly series: MediaIndex
	) {}

	/** Reads the monitored library once, for all releases of a run. */
	static async load(): Promise<ReleaseMatcher> {
		const [monitoredMovies, monitoredSeries, alternates] = await Promise.all([
			db
				.select({
					id: movies.id,
					title: movies.title,
					originalTitle: movies.originalTitle,
					year: movies.year,
					tmdbId: movies.tmdbId,
					imdbId: movies.imdbId
				})
				.from(movies)
				.where(eq(movies.monitored, true)),
			db
				.select({
					id: series.id,
					title: series.title,
					originalTitle: series.originalTitle,
					year: series.year,
					tmdbId: series.tmdbId,
					tvdbId: series.tvdbId,
					imdbId: series.imdbId
				})
				.from(series)
				.where(eq(series.monitored, true)),
			db
				.select({
					mediaType: alternateTitles.mediaType,
					mediaId: alternateTitles.mediaId,
					title: alternateTitles.title
				})
				.from(alternateTitles)
		]);

		const titles = { movie: new Map<string, string[]>(), series: new Map<string, string[]>() };
		for (const { mediaType, mediaId, title } of alternates) {
			const known = titles[mediaType].get(mediaId);
			if (known) known.push(title);
			else titles[mediaType].set(mediaId, [title]);
		}

		return new ReleaseMatcher(
			new MediaIndex(monitoredMovies, titles.movie),
			new MediaIndex(monitoredSeries, titles.series)
		);
	}

	/** The items are of one kind: a release with a season or episode is no movie. */
	match(release: ReleaseResult): MatchedMedia {
		const parsed = parseRelease(release.title, { sourceLanguage: release.sourceLanguage });
		const type = parsed.episode ? 'series' : 'movie';
		const index = type === 'movie' ? this.movies : this.series;

		const ids = externalIds(release);
		const naming = new Map(ids);
		if (isFiledAsOtherKind(release, type)) naming.delete('tmdb');

		// IDs that name an item decide: it is that item, or none where they do not agree.
		const named = index.findByExternalId(naming);
		if (named) {
			const agreed = named.filter((item) => !contradict(naming, item.externalIds));
			return { type, ids: agreed.map((item) => item.id) };
		}

		// Remakes share their title, so a movie needs its year too.
		if (type === 'movie' && !parsed.year) return { type, ids: [] };
		const byTitle = index.findByTitle(parsed.cleanTitle).filter(
			(item) =>
				!contradict(ids, item.externalIds) &&
				(type === 'series' || item.year !== undefined) &&
				matchReleaseToTarget({
					releaseTitle: parsed.cleanTitle,
					releaseYear: parsed.year,
					targetTitles: item.titles,
					targetYear: item.year,
					yearMode: type === 'series' ? 'forward-drift' : 'strict',
					minimumSimilarity: 1
				}).matched
		);
		return { type, ids: byTitle.map((item) => item.id) };
	}
}
