import { isTvSearch, type IIndexer, type ReleaseResult, type SearchCriteria } from '../types';

/** Covers the search of a season's missing episodes, one after the other. */
const KEEP_MS = 15 * 60_000;
const MAX_KEPT = 200;

/** What only the search around the request looks at. */
const NOT_IN_THE_REQUEST = new Set([
	'searchTitles',
	'language',
	'audioPreference',
	'indexerIds',
	'signal',
	'deadline'
]);

/**
 * Searches by the title of a series alone.
 *
 * Next to "Show S01E02" the search of an episode asks for "Show", for trackers
 * that name their releases otherwise. That request is the same for every
 * episode: looking for the twenty missing ones of a series sent it twenty times
 * and used up the requests a tracker allows. Background searches ask once and
 * use the answer again for a while.
 */
export class TitleSearches {
	private readonly kept = new Map<string, { at: number; releases: ReleaseResult[] }>();

	async search(indexer: IIndexer, criteria: SearchCriteria): Promise<ReleaseResult[]> {
		if (!isShared(criteria)) return indexer.search(criteria);

		const key = keyOf(indexer, criteria);
		const known = this.kept.get(key);
		if (known && Date.now() - known.at < KEEP_MS) return copyOf(known.releases);

		const releases = await indexer.search(criteria);
		// A search that was cancelled answers with what it had until then.
		if (!criteria.signal?.aborted) this.keep(key, copyOf(releases));
		return releases;
	}

	private keep(key: string, releases: ReleaseResult[]): void {
		const now = Date.now();
		this.kept.delete(key);
		this.kept.set(key, { at: now, releases });
		// In the order they came in: the first ones are the oldest.
		for (const [other, { at }] of this.kept) {
			if (now - at < KEEP_MS && this.kept.size <= MAX_KEPT) break;
			this.kept.delete(other);
		}
	}
}

function isShared(criteria: SearchCriteria): boolean {
	return (
		criteria.searchSource === 'automatic' &&
		isTvSearch(criteria) &&
		criteria.season === undefined &&
		criteria.episode === undefined
	);
}

function keyOf(indexer: IIndexer, criteria: SearchCriteria): string {
	const request = Object.entries(criteria)
		.filter(([name, value]) => value !== undefined && !NOT_IN_THE_REQUEST.has(name))
		.sort(([a], [b]) => (a < b ? -1 : 1));
	return JSON.stringify([indexer.id, request]);
}

/** The search that uses a release may add to it. */
function copyOf(releases: ReleaseResult[]): ReleaseResult[] {
	return releases.map((release) => ({ ...release }));
}
