/**
 * Release feed
 *
 * Asks every suitable indexer once for its newest releases and hands those that
 * are for a monitored movie or series to the search service, which decides about
 * them by the rules of a search.
 */

import { importedFiles } from '#lib/server/arr-import/imported-files.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import type { IndexerSearchResult, ReleaseResult } from '#lib/server/indexers/types/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { taskSettingsService } from '#lib/server/tasks/TaskSettingsService.js';
import { TaskCancelledException } from '#lib/server/tasks/TaskCancelledException.js';
import { isAutoSearchGloballyPaused } from '../global-search-pause.js';
import {
	monitoringSearchService,
	type CandidateUpgrades,
	type SearchResults
} from '../search/MonitoringSearchService.js';
import { ReleaseMatcher } from './release-matcher.js';
import {
	fingerprint,
	forgetOtherIndexers,
	getSeenReleases,
	MAX_SEEN_RELEASES,
	rememberReleases
} from './seen-releases.js';

const logger = createChildLogger({ module: 'ReleaseFeedService', logDomain: 'monitoring' });

/** How far a run goes back when an indexer published more than a page since the last one. */
export const MAX_PAGES_PER_INDEXER = 5;

export interface ReleaseFeedResult {
	/** What the search service did with the matched releases; undefined without any. */
	results?: SearchResults;
	indexersAsked: number;
	indexersFailed: number;
	releasesSeen: number;
	releasesNew: number;
	releasesMatched: number;
	waitingForImport?: boolean;
}

/** What one indexer had to offer. */
interface IndexerFeed {
	seen: number;
	fresh: ReleaseResult[];
	/** To store once the fresh releases were evaluated; undefined when nothing was read. */
	remember?: string[];
}

export class ReleaseFeedService {
	async sync(signal?: AbortSignal): Promise<ReleaseFeedResult> {
		const result: ReleaseFeedResult = {
			indexersAsked: 0,
			indexersFailed: 0,
			releasesSeen: 0,
			releasesNew: 0,
			releasesMatched: 0
		};
		if (await isAutoSearchGloballyPaused()) {
			logger.info('[ReleaseFeed] Skipping - automatic search is globally paused');
			return result;
		}
		if (await importedFiles.areWaiting()) {
			logger.info('[ReleaseFeed] Skipping - imported titles still wait for their files');
			return { ...result, waitingForImport: true };
		}

		const indexerManager = await getIndexerManager();
		const firstPages = await indexerManager.fetchNewestReleases();
		const feeds = new Map<string, IndexerFeed>();
		for (const page of firstPages) {
			throwIfCancelled(signal);
			const feed = await this.readFeed(page, signal);
			feeds.set(page.indexerId, feed);
			result.indexersAsked++;
			if (!feed.remember) result.indexersFailed++;
			result.releasesSeen += feed.seen;
			result.releasesNew += feed.fresh.length;
		}
		throwIfCancelled(signal);

		const fresh = [...feeds.values()].flatMap((feed) => feed.fresh);
		if (fresh.length > 0) {
			const { movies, series, matched } = await this.matchReleases(fresh);
			result.releasesMatched = matched;
			if (matched > 0) {
				result.results = await monitoringSearchService.grabFromCandidates(
					{ movies, series },
					{ signal, upgrades: await this.wantedUpgrades() }
				);
				const { paused, waitingForImport, cancelled } = result.results;
				if (paused || waitingForImport || cancelled) return { ...result, waitingForImport };
			}
		}

		// Only now: a run that was cancelled, paused or had to wait for imports before
		// it looked at its releases gets them again. A search or a grab that failed
		// has looked at them: the feed does not try again, the searches catch up.
		for (const [indexerId, { remember }] of feeds) {
			if (remember) await rememberReleases(indexerId, remember);
		}
		await forgetOtherIndexers((await indexerManager.getIndexers()).map(({ id }) => id));

		return result;
	}

	/** The feed only replaces files where one of the upgrade tasks would. */
	private async wantedUpgrades(): Promise<CandidateUpgrades> {
		if (await taskSettingsService.isTaskEnabled('upgrade')) return 'all';
		return (await taskSettingsService.isTaskEnabled('cutoffUnmet')) ? 'cutoffUnmet' : 'none';
	}

	/**
	 * The unseen releases of an indexer, newest first, from as many pages as it
	 * takes to get back to what is known.
	 */
	private async readFeed(
		firstPage: IndexerSearchResult,
		signal?: AbortSignal
	): Promise<IndexerFeed> {
		const { indexerId, indexerName } = firstPage;
		if (firstPage.error) {
			logger.warn(
				{ indexerId, indexerName, error: firstPage.error },
				'[ReleaseFeed] Could not read the newest releases'
			);
			return { seen: 0, fresh: [] };
		}

		const known = new Set(await getSeenReleases(indexerId));
		const read = new Map<string, ReleaseResult>();
		let seen = 0;
		let offset = 0;
		let page = firstPage;
		let before: string[] = [];
		for (let pages = 1; ; pages++) {
			const keys = page.results.map((release) => fingerprint(release.guid));
			// An indexer that does not tell how many entries its answer held is counted in
			// the releases that could be read. Where the answer held more, the next page
			// begins too early and repeats some, which their GUID sorts out.
			const entries = page.entries ?? keys.length;
			seen += keys.length;
			offset += entries;
			for (const release of page.results) {
				const key = fingerprint(release.guid);
				if (!read.has(key)) read.set(key, release);
			}

			// Nothing to catch up with: the first run, or an indexer that had no release yet.
			if (known.size === 0) break;
			// The list ended.
			if (entries === 0) break;
			// A page on which no entry could be read has nothing to go by, and is read past.
			if (keys.length > 0) {
				// The page before it over again, as an indexer that ignores the offset sends
				// it. A page that only repeats releases is read past: new ones can follow.
				if (keys.every((key, index) => key === before[index])) break;
				// The oldest one decides: a known release further up can be a pinned one.
				if (known.has(keys[keys.length - 1])) break;
			}
			if (pages === MAX_PAGES_PER_INDEXER) {
				logger.info(
					{ indexerId, indexerName, pages, releases: read.size },
					'[ReleaseFeed] Stopped at the page limit; older new releases are left to the searches'
				);
				break;
			}

			throwIfCancelled(signal);
			const indexerManager = await getIndexerManager();
			const [next] = await indexerManager.fetchNewestReleases({
				indexerIds: [indexerId],
				offset
			});
			if (!next || next.error) {
				// Trying again in every run would not help an indexer that has no
				// further pages. What is behind this one is left to the searches.
				logger.warn(
					{ indexerId, indexerName, page: pages + 1, error: next?.error },
					'[ReleaseFeed] Could not read further releases'
				);
				break;
			}
			before = keys;
			page = next;
		}

		return {
			seen,
			fresh: [...read].filter(([key]) => !known.has(key)).map(([, release]) => release),
			// An indexer that ignores the limit has to be remembered as a whole.
			remember: [...new Set([...read.keys(), ...known])].slice(
				0,
				Math.max(MAX_SEEN_RELEASES, firstPage.results.length)
			)
		};
	}

	private async matchReleases(releases: ReleaseResult[]) {
		const matcher = await ReleaseMatcher.load();
		const movies = new Map<string, ReleaseResult[]>();
		const series = new Map<string, ReleaseResult[]>();
		let matched = 0;
		for (const release of releases) {
			const { type, ids } = matcher.match(release);
			if (ids.length > 0) matched++;
			const candidates = type === 'movie' ? movies : series;
			for (const id of ids) {
				const known = candidates.get(id);
				if (known) known.push(release);
				else candidates.set(id, [release]);
			}
		}
		return { movies, series, matched };
	}
}

function throwIfCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw new TaskCancelledException('releaseFeedSync');
}

export const releaseFeedService = new ReleaseFeedService();
