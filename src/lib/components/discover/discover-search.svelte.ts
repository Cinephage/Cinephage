import { searchTmdb } from '#lib/api/discover.js';
import { getLibraryStatus, type LibraryStatusMapResponse } from '#lib/api/library.js';

/**
 * The Discover page's title search.
 *
 * Typing is debounced into one request per burst, a newer search aborts the
 * one still in flight, and only the newest search may write results: TMDB
 * answers can land out of order, and an answer for "the l" must never replace
 * the one for "the lord".
 *
 * Settled searches are remembered for the rest of the session, so opening a
 * result and coming back shows the same list (pages loaded by scrolling
 * included) without asking TMDB again.
 */
export type DiscoverSearchResult = Record<string, unknown> & { id: number; media_type?: string };

export interface DiscoverSearchPagination {
	page: number;
	total_pages: number;
	total_results: number;
}

export interface DiscoverSearchOptions {
	/** TMDB catalogue filter (`all`, `movie`, `tv`, ...). */
	type: () => string;
	/** Hide titles already in the library. */
	excludeInLibrary: () => boolean;
	/** Called once per search that settles with a query; keeps `?q` in the URL. */
	onQuery?: (query: string) => void;
	/** Called when the newest search fails (aborted searches never report). */
	onError?: (error: unknown) => void;
	debounceMs?: number;
}

export interface DiscoverSearch {
	/** Text in the search box. */
	query: string;
	readonly results: DiscoverSearchResult[];
	readonly pagination: DiscoverSearchPagination | null;
	readonly searching: boolean;
	/** The box changed: update the text, search after the debounce. */
	input(text: string): void;
	/** Search the current text now (Enter, filter change), dropping any pending debounce. */
	run(): Promise<void>;
	/**
	 * Show the remembered answer for the current text and filters (coming back
	 * to the page) and only re-check which titles are in the library; search
	 * when nothing is remembered.
	 */
	resume(): Promise<void>;
	/** Empty the box and the results, cancelling anything pending or in flight. */
	clear(): void;
	/** Append the next page of the current search. */
	loadMore(): Promise<void>;
	/** Cancel the pending debounce and in-flight request (component teardown). */
	dispose(): void;
}

export const DISCOVER_SEARCH_DEBOUNCE_MS = 300;

/** How long a settled search may be shown again without asking TMDB. */
export const DISCOVER_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 20;

interface RememberedSearch {
	results: DiscoverSearchResult[];
	pagination: DiscoverSearchPagination | null;
	at: number;
}

// Module scope on purpose: it outlives the page component, which is
// destroyed when a result is opened and created again on the way back.
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a plain lookup, nothing renders from it
const remembered = new Map<string, RememberedSearch>();

function cacheKey(text: string, type: string, excludeInLibrary: boolean): string {
	return JSON.stringify([text, type, excludeInLibrary]);
}

function recall(key: string): RememberedSearch | undefined {
	const entry = remembered.get(key);
	if (!entry) return undefined;
	if (Date.now() - entry.at > DISCOVER_SEARCH_CACHE_TTL_MS) {
		remembered.delete(key);
		return undefined;
	}
	return entry;
}

function remember(
	key: string,
	results: DiscoverSearchResult[],
	pagination: DiscoverSearchPagination | null
): void {
	remembered.delete(key);
	remembered.set(key, { results, pagination, at: Date.now() });
	while (remembered.size > CACHE_MAX_ENTRIES) {
		const oldest = remembered.keys().next().value;
		if (oldest === undefined) break;
		remembered.delete(oldest);
	}
}

/** Forget every remembered search (tests). */
export function clearDiscoverSearchCache(): void {
	remembered.clear();
}

function resultKey(r: DiscoverSearchResult): string {
	return r.id + (r.media_type || '');
}

function isAbort(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'AbortError';
}

export function createDiscoverSearch(
	initialQuery: string,
	options: DiscoverSearchOptions
): DiscoverSearch {
	let query = $state(initialQuery);
	let results = $state<DiscoverSearchResult[]>([]);
	let pagination = $state<DiscoverSearchPagination | null>(null);
	let searching = $state(false);

	let timer: ReturnType<typeof setTimeout> | undefined;
	let controller: AbortController | undefined;
	// Bumped by every search, clear and dispose; a response may only write
	// state while its ticket is still the newest one.
	let ticket = 0;

	function cancelTimer(): void {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	}

	/** Invalidate whatever is in flight and hand out the next ticket. */
	function supersede(): { mine: number; signal: AbortSignal } {
		controller?.abort();
		controller = new AbortController();
		return { mine: ++ticket, signal: controller.signal };
	}

	function currentKey(text: string): string {
		return cacheKey(text, options.type(), options.excludeInLibrary());
	}

	// Coming back to the page: show the remembered answer in the first render,
	// so the list is there when the browser restores the scroll position.
	const initialText = initialQuery.trim();
	const initialHit = initialText ? recall(currentKey(initialText)) : undefined;
	if (initialHit) {
		results = initialHit.results;
		pagination = initialHit.pagination;
	}

	function params(text: string, page?: number): Record<string, string> {
		return {
			query: text,
			type: options.type(),
			...(page ? { page: String(page) } : {}),
			...(options.excludeInLibrary() ? { exclude_in_library: 'true' } : {})
		};
	}

	async function run(): Promise<void> {
		cancelTimer();
		const text = query.trim();
		options.onQuery?.(text);

		if (!text) {
			supersede();
			results = [];
			pagination = null;
			searching = false;
			return;
		}

		const { mine, signal } = supersede();
		searching = true;
		try {
			const data = await searchTmdb(params(text), { signal });
			if (mine !== ticket) return;
			results = (data.results ?? []) as DiscoverSearchResult[];
			pagination = data.pagination ?? null;
			remember(currentKey(text), results, pagination);
		} catch (error) {
			if (mine !== ticket || isAbort(error)) return;
			results = [];
			options.onError?.(error);
		} finally {
			if (mine === ticket) searching = false;
		}
	}

	async function loadMore(): Promise<void> {
		const current = pagination;
		if (!current || current.page >= current.total_pages || searching) return;
		const text = query.trim();
		if (!text) return;

		const { mine, signal } = supersede();
		searching = true;
		try {
			const data = await searchTmdb(params(text, current.page + 1), { signal });
			if (mine !== ticket) return;
			const seen = results.map(resultKey);
			const fresh = ((data.results ?? []) as DiscoverSearchResult[]).filter(
				(r) => !seen.includes(resultKey(r))
			);
			results = [...results, ...fresh];
			pagination = data.pagination ?? current;
			remember(currentKey(text), results, pagination);
		} catch (error) {
			if (mine !== ticket || isAbort(error)) return;
			options.onError?.(error);
		} finally {
			if (mine === ticket) searching = false;
		}
	}

	/**
	 * A title may have been added (or removed) on its own page since the answer
	 * was remembered. Ask the library, not TMDB, and update the badges.
	 */
	async function refreshLibraryStatus(
		key: string,
		mine: number,
		signal: AbortSignal
	): Promise<void> {
		const ids = results
			.filter((r) => r.media_type !== 'music' && r.media_type !== 'person')
			.map((r) => r.id);
		if (ids.length === 0) return;
		try {
			const response = (await getLibraryStatus({
				tmdbIds: ids,
				signal
			})) as LibraryStatusMapResponse;
			if (mine !== ticket) return;
			const status = response.status ?? {};
			const updated = results
				.map((r) => {
					if (r.media_type === 'music' || r.media_type === 'person') return r;
					const s = status[r.id];
					// Movie and TV ids live in separate TMDB namespaces and can
					// collide - only trust an entry that actually matches this
					// result's own media type.
					const matches = s && s.mediaType === r.media_type;
					return {
						...r,
						inLibrary: matches ? (s.inLibrary ?? false) : false,
						hasFile: matches ? (s.hasFile ?? false) : false,
						libraryId: matches ? s.libraryId : undefined
					};
				})
				.filter((r) => !(options.excludeInLibrary() && r.inLibrary === true));
			const removed = results.length - updated.length;
			const adjustedPagination =
				removed > 0 && pagination
					? {
							...pagination,
							total_results: Math.max(0, pagination.total_results - removed)
						}
					: pagination;
			results = updated;
			pagination = adjustedPagination;
			remember(key, updated, adjustedPagination);
		} catch {
			// The remembered badges stay; a failed check is not worth a toast.
		}
	}

	async function resume(): Promise<void> {
		cancelTimer();
		const text = query.trim();
		const key = currentKey(text);
		const hit = text ? recall(key) : undefined;
		if (!hit) return run();

		options.onQuery?.(text);
		const { mine, signal } = supersede();
		searching = false;
		results = hit.results;
		pagination = hit.pagination;
		await refreshLibraryStatus(key, mine, signal);
	}

	function dispose(): void {
		cancelTimer();
		controller?.abort();
		ticket++;
		searching = false;
	}

	return {
		get query() {
			return query;
		},
		set query(text: string) {
			query = text;
		},
		get results() {
			return results;
		},
		get pagination() {
			return pagination;
		},
		get searching() {
			return searching;
		},
		input(text: string) {
			query = text;
			cancelTimer();
			timer = setTimeout(() => void run(), options.debounceMs ?? DISCOVER_SEARCH_DEBOUNCE_MS);
		},
		run,
		resume,
		clear() {
			query = '';
			void run();
		},
		loadMore,
		dispose
	};
}
