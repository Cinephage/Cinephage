// @vitest-environment jsdom
/**
 * The Discover search box: one request per typing burst, Enter searches at
 * once, and an older answer that lands late never replaces a newer one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	clearDiscoverSearchCache,
	createDiscoverSearch,
	DISCOVER_SEARCH_CACHE_TTL_MS,
	DISCOVER_SEARCH_DEBOUNCE_MS,
	type DiscoverSearchResult
} from './discover-search.svelte.js';

const searchTmdbMock = vi.hoisted(() => vi.fn());
const getLibraryStatusMock = vi.hoisted(() => vi.fn());

vi.mock('#lib/api/discover.js', () => ({ searchTmdb: searchTmdbMock }));
vi.mock('#lib/api/library.js', () => ({ getLibraryStatus: getLibraryStatusMock }));

interface Deferred {
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
	signal: AbortSignal;
	query: string;
}

/** Make every searchTmdb call hang until the test settles it by hand. */
function holdRequests(): Deferred[] {
	const calls: Deferred[] = [];
	searchTmdbMock.mockImplementation(
		(params: Record<string, string>, options: { signal: AbortSignal }) =>
			new Promise((resolve, reject) => {
				calls.push({ resolve, reject, signal: options.signal, query: params.query });
			})
	);
	return calls;
}

function answer(title: string, page = 1, total_pages = 1) {
	const results: DiscoverSearchResult[] = [{ id: title.length, media_type: 'movie', title }];
	return { results, pagination: { page, total_pages, total_results: results.length } };
}

function makeSearch(initial = '', onQuery = vi.fn(), onError = vi.fn()) {
	return createDiscoverSearch(initial, {
		type: () => 'all',
		excludeInLibrary: () => false,
		onQuery,
		onError
	});
}

beforeEach(() => {
	searchTmdbMock.mockReset();
	getLibraryStatusMock.mockReset();
	getLibraryStatusMock.mockResolvedValue({ success: true, status: {} });
	clearDiscoverSearchCache();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('createDiscoverSearch', () => {
	it('sends one request with the final text for rapid typing', async () => {
		vi.useFakeTimers();
		searchTmdbMock.mockResolvedValue(answer('The Lord of the Rings'));
		const onQuery = vi.fn();
		const search = makeSearch('', onQuery);

		const text = 'the lord of the rings';
		for (let i = 1; i <= text.length; i++) {
			search.input(text.slice(0, i));
			await vi.advanceTimersByTimeAsync(120);
		}
		expect(searchTmdbMock).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(DISCOVER_SEARCH_DEBOUNCE_MS);
		expect(searchTmdbMock).toHaveBeenCalledTimes(1);
		expect(searchTmdbMock.mock.calls[0][0]).toEqual({ query: text, type: 'all' });
		// The URL is written once, for the settled query, not per keystroke.
		expect(onQuery).toHaveBeenCalledTimes(1);
		expect(onQuery).toHaveBeenCalledWith(text);
		expect(search.results[0].title).toBe('The Lord of the Rings');
	});

	it('never lets an older answer that lands late overwrite a newer one', async () => {
		const calls = holdRequests();
		const search = makeSearch();

		search.query = 'the l';
		void search.run();
		search.query = 'the lo';
		const newer = search.run();

		expect(calls.map((c) => c.query)).toEqual(['the l', 'the lo']);
		expect(calls[0].signal.aborted).toBe(true);
		expect(calls[1].signal.aborted).toBe(false);

		calls[1].resolve(answer('newer'));
		await newer;
		expect(search.results[0].title).toBe('newer');
		expect(search.searching).toBe(false);

		// The stale "the l" answer arrives afterwards (e.g. the server ignored the abort).
		calls[0].resolve(answer('older'));
		await Promise.resolve();
		await Promise.resolve();
		expect(search.results[0].title).toBe('newer');
		expect(search.pagination?.total_results).toBe(1);
	});

	it('does not report an error for an aborted request', async () => {
		const calls = holdRequests();
		const onError = vi.fn();
		const search = makeSearch('', vi.fn(), onError);

		search.query = 'alien';
		const first = search.run();
		search.query = 'aliens';
		const second = search.run();
		calls[0].reject(new DOMException('aborted', 'AbortError'));
		calls[1].resolve(answer('Aliens'));
		await Promise.all([first, second]);

		expect(onError).not.toHaveBeenCalled();
		expect(search.results[0].title).toBe('Aliens');
	});

	it('searches at once on run (Enter), dropping the pending debounce', async () => {
		vi.useFakeTimers();
		searchTmdbMock.mockResolvedValue(answer('Dune'));
		const search = makeSearch();

		search.input('dune');
		await search.run();
		expect(searchTmdbMock).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(DISCOVER_SEARCH_DEBOUNCE_MS * 2);
		expect(searchTmdbMock).toHaveBeenCalledTimes(1);
	});

	it('clear resets results and keeps an in-flight answer from coming back', async () => {
		const calls = holdRequests();
		const onQuery = vi.fn();
		const search = makeSearch('', onQuery);

		search.query = 'alien';
		const pending = search.run();
		search.clear();

		expect(calls[0].signal.aborted).toBe(true);
		expect(onQuery).toHaveBeenLastCalledWith('');
		calls[0].resolve(answer('Alien'));
		await pending;

		expect(search.query).toBe('');
		expect(search.results).toEqual([]);
		expect(search.pagination).toBeNull();
		expect(search.searching).toBe(false);
	});

	it('drops a load-more page that belongs to an older query', async () => {
		const calls = holdRequests();
		const search = makeSearch();

		search.query = 'star';
		const first = search.run();
		calls[0].resolve(answer('Star', 1, 3));
		await first;

		const more = search.loadMore();
		expect(calls[1].query).toBe('star');
		search.query = 'star trek';
		const next = search.run();
		calls[2].resolve(answer('Star Trek'));
		await next;
		calls[1].resolve(answer('Star page two', 2, 3));
		await more;

		expect(search.results.map((r) => r.title)).toEqual(['Star Trek']);
	});
});

/**
 * Opening a result destroys the page; coming back creates it again with the
 * same ?q. The list must come back as it was, without a new TMDB search.
 */
describe('coming back to a search', () => {
	function makeSearchWith(initial: string, type = 'all', excludeInLibrary = false) {
		return createDiscoverSearch(initial, {
			type: () => type,
			excludeInLibrary: () => excludeInLibrary,
			onQuery: vi.fn(),
			onError: vi.fn()
		});
	}

	async function searchOnce(text: string, type = 'all') {
		searchTmdbMock.mockResolvedValueOnce({
			results: [
				{ id: 1, media_type: 'movie', title: 'One' },
				{ id: 2, media_type: 'tv', name: 'Two' }
			],
			pagination: { page: 1, total_pages: 2, total_results: 3 }
		});
		const search = makeSearchWith('', type);
		search.query = text;
		await search.run();
		search.dispose();
		return search;
	}

	it('shows the remembered results at once and does not search again', async () => {
		await searchOnce('alien');
		searchTmdbMock.mockClear();

		const back = makeSearchWith('alien');
		// Already there in the first render, before resume runs.
		expect(back.results.map((r) => r.id)).toEqual([1, 2]);
		expect(back.pagination?.total_pages).toBe(2);

		await back.resume();
		expect(searchTmdbMock).not.toHaveBeenCalled();
		expect(back.results.map((r) => r.id)).toEqual([1, 2]);
		expect(back.searching).toBe(false);
	});

	it('keeps pages loaded by scrolling', async () => {
		const first = makeSearchWith('');
		searchTmdbMock.mockResolvedValueOnce({
			results: [{ id: 1, media_type: 'movie' }],
			pagination: { page: 1, total_pages: 2, total_results: 2 }
		});
		first.query = 'alien';
		await first.run();
		searchTmdbMock.mockResolvedValueOnce({
			results: [{ id: 2, media_type: 'movie' }],
			pagination: { page: 2, total_pages: 2, total_results: 2 }
		});
		await first.loadMore();
		first.dispose();
		searchTmdbMock.mockClear();

		const back = makeSearchWith('alien');
		await back.resume();
		expect(searchTmdbMock).not.toHaveBeenCalled();
		expect(back.results.map((r) => r.id)).toEqual([1, 2]);
		expect(back.pagination?.page).toBe(2);
	});

	it('updates the in-library badge from the library, not from TMDB', async () => {
		await searchOnce('alien');
		searchTmdbMock.mockClear();
		getLibraryStatusMock.mockResolvedValueOnce({
			success: true,
			status: { 1: { inLibrary: true, hasFile: false, mediaType: 'movie', libraryId: 'm1' } }
		});

		const back = makeSearchWith('alien');
		await back.resume();
		expect(getLibraryStatusMock).toHaveBeenCalledWith({
			tmdbIds: [1, 2],
			signal: expect.any(AbortSignal)
		});
		expect(searchTmdbMock).not.toHaveBeenCalled();
		expect(back.results[0]).toMatchObject({ id: 1, inLibrary: true, libraryId: 'm1' });
		expect(back.results[1]).toMatchObject({ id: 2, inLibrary: false });
	});

	it('ignores a status entry whose media type does not match the result', async () => {
		// Movie and TV ids are separate TMDB namespaces and can collide; a
		// stale/mismatched entry must never be applied to the wrong title.
		await searchOnce('alien');
		searchTmdbMock.mockClear();
		getLibraryStatusMock.mockResolvedValueOnce({
			success: true,
			status: { 1: { inLibrary: true, hasFile: true, mediaType: 'tv', libraryId: 's1' } }
		});

		const back = makeSearchWith('alien');
		await back.resume();
		expect(back.results[0]).toMatchObject({ id: 1, inLibrary: false, hasFile: false });
	});

	it('keeps total_results in sync after filtering out newly-in-library titles', async () => {
		searchTmdbMock.mockResolvedValueOnce({
			results: [
				{ id: 1, media_type: 'movie' },
				{ id: 2, media_type: 'movie' }
			],
			pagination: { page: 1, total_pages: 1, total_results: 2 }
		});
		const first = makeSearchWith('', 'all', true);
		first.query = 'alien';
		await first.run();
		first.dispose();
		getLibraryStatusMock.mockResolvedValueOnce({
			success: true,
			status: { 1: { inLibrary: true, hasFile: false, mediaType: 'movie' } }
		});

		const back = makeSearchWith('alien', 'all', true);
		await back.resume();
		expect(back.results.map((r) => r.id)).toEqual([2]);
		expect(back.pagination?.total_results).toBe(1);
	});

	it('drops a title added meanwhile when "hide in library" is on', async () => {
		searchTmdbMock.mockResolvedValueOnce({
			results: [
				{ id: 1, media_type: 'movie' },
				{ id: 2, media_type: 'movie' }
			],
			pagination: { page: 1, total_pages: 1, total_results: 2 }
		});
		const first = makeSearchWith('', 'all', true);
		first.query = 'alien';
		await first.run();
		first.dispose();
		getLibraryStatusMock.mockResolvedValueOnce({
			success: true,
			status: { 1: { inLibrary: true, hasFile: false, mediaType: 'movie' } }
		});

		const back = makeSearchWith('alien', 'all', true);
		await back.resume();
		expect(back.results.map((r) => r.id)).toEqual([2]);
	});

	it('searches when the filters differ from the remembered search', async () => {
		await searchOnce('alien', 'all');
		searchTmdbMock.mockClear();
		searchTmdbMock.mockResolvedValueOnce(answer('Alien'));

		const back = makeSearchWith('alien', 'movie');
		expect(back.results).toEqual([]);
		await back.resume();
		expect(searchTmdbMock).toHaveBeenCalledTimes(1);
	});

	it('searches again once the remembered answer is too old', async () => {
		vi.useFakeTimers();
		await searchOnce('alien');
		searchTmdbMock.mockClear();
		vi.advanceTimersByTime(DISCOVER_SEARCH_CACHE_TTL_MS + 1);
		searchTmdbMock.mockResolvedValueOnce(answer('Alien'));

		const back = makeSearchWith('alien');
		await back.resume();
		expect(searchTmdbMock).toHaveBeenCalledTimes(1);
	});

	it('Enter after coming back still asks TMDB', async () => {
		await searchOnce('alien');
		searchTmdbMock.mockClear();
		searchTmdbMock.mockResolvedValueOnce(answer('Alien'));

		const back = makeSearchWith('alien');
		await back.resume();
		await back.run();
		expect(searchTmdbMock).toHaveBeenCalledTimes(1);
	});
});
