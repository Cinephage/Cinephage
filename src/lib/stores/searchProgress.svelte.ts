/**
 * Search Progress Store
 *
 * Svelte 5 runes-based store for handling search progress via SSE streaming.
 */

import type { SearchProgressUpdate } from '#lib/types/search.js';

export interface SearchState {
	isActive: boolean;
	phase: string;
	message: string;
	percentComplete: number;
	details?: {
		releaseName?: string;
		releaseType?: string;
		seasons?: number[];
		episodeCount?: number;
		score?: number;
		decision?: string;
		rejectionReason?: string;
		coveragePercent?: number;
	};
}

export interface SearchResults {
	success: boolean;
	error?: string;
	errors?: string[];
	issues?: Array<{
		code:
			| 'NO_DOWNLOAD_CLIENT'
			| 'NO_INDEXER_AVAILABLE'
			| 'INDEXER_TIMEOUT'
			| 'INDEXER_RATE_LIMITED'
			| 'GENERIC_ERROR';
		message: string;
		suggestion?: string;
		count?: number;
	}>;
	results?: unknown[];
	// Movie search fields
	found?: boolean;
	grabbed?: boolean;
	releaseName?: string;
	queueItemId?: string;
	// Series search fields
	summary?: {
		searched: number;
		found: number;
		grabbed: number;
		seasonPacksGrabbed?: number;
		individualEpisodesGrabbed?: number;
	};
	seasonPacks?: unknown[];
}

export interface StartSearchOptions {
	/**
	 * Wait while the server is busy with another search for the same item (409)
	 * and start afterwards, instead of failing.
	 */
	waitWhileBusy?: boolean;
}

/** How often a search that found the server busy asks again. */
const BUSY_RETRY_MS = 3_000;
/** Give up waiting for the other search after this long. */
const BUSY_TIMEOUT_MS = 15 * 60_000;

/**
 * Create a reactive search progress store
 *
 * The store shows one search at a time. A search started while another one runs
 * waits in line; the line is kept here rather than on the server, because every
 * waiting request would hold one of the few connections a browser opens per host.
 */
export function createSearchProgress() {
	let state = $state<SearchState>({
		isActive: false,
		phase: '',
		message: '',
		percentComplete: 0
	});

	let results = $state<SearchResults | null>(null);
	let eventSource = $state<EventSource | null>(null);
	/** Settles when the last search in line is done. */
	let line: Promise<unknown> = Promise.resolve();

	/**
	 * Start a search with SSE streaming, after the ones already in line
	 */
	function startSearch(
		url: string,
		options?: RequestInit,
		{ waitWhileBusy = false }: StartSearchOptions = {}
	): Promise<SearchResults> {
		const search = line.then(() => runSearch(url, options, waitWhileBusy));
		// The caller reads the results and resets the store when its search settles.
		// The next one starts in a later task, so it does not lose its state to that.
		line = search
			.catch(() => undefined)
			.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
		return search;
	}

	/** Send the request, asking again while another search holds the item. */
	async function request(
		url: string,
		options: RequestInit | undefined,
		waitWhileBusy: boolean
	): Promise<Response> {
		const giveUpAt = Date.now() + BUSY_TIMEOUT_MS;
		while (true) {
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json'
				},
				...options
			});
			if (response.status !== 409 || !waitWhileBusy || Date.now() >= giveUpAt) return response;

			state.message = 'Waiting for another search to finish...';
			await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
		}
	}

	function runSearch(
		url: string,
		options: RequestInit | undefined,
		waitWhileBusy: boolean
	): Promise<SearchResults> {
		return new Promise((resolve, reject) => {
			// Reset state
			state = {
				isActive: true,
				phase: 'initializing',
				message: 'Starting search...',
				percentComplete: 0
			};
			results = null;

			// Close any existing connection
			if (eventSource) {
				eventSource.close();
			}

			// For POST requests with SSE response, we need to use fetch + ReadableStream
			// instead of EventSource since EventSource only supports GET
			request(url, options, waitWhileBusy)
				.then(async (response) => {
					if (!response.ok) {
						const error = await response.json();
						throw new Error(error.error || 'Search failed');
					}

					if (!response.body) {
						throw new Error('No response body');
					}

					const reader = response.body.getReader();
					const decoder = new TextDecoder();
					let buffer = '';
					let eventType = '';
					let eventData: unknown = null;
					const completed = false;

					while (true) {
						const { done, value } = await reader.read();
						if (done) break;

						buffer += decoder.decode(value, { stream: true });
						const lines = buffer.split('\n');
						buffer = lines.pop() || '';

						for (const line of lines) {
							if (line.startsWith(':')) continue; // Skip SSE comments (heartbeat keepalive)
							if (line.startsWith('event: ')) {
								eventType = line.slice(7).trim();
							} else if (line.startsWith('data: ')) {
								try {
									eventData = JSON.parse(line.slice(6));
								} catch {
									eventData = null;
								}
							} else if (line === '' && eventType) {
								// Process complete event
								handleEvent(eventType, eventData);

								if (eventType === 'search:completed') {
									state.isActive = false;
									results = eventData as SearchResults;
									resolve(results);
									return;
								}

								if (eventType === 'search:error') {
									state.isActive = false;
									results = eventData as SearchResults;
									reject(new Error(results.error || 'Search failed'));
									return;
								}

								// Reset for next event
								eventType = '';
								eventData = null;
							}
						}
					}

					// Stream ended without completion event
					if (!completed) {
						state.isActive = false;
						reject(new Error('Search stream ended unexpectedly'));
					}
				})
				.catch((error) => {
					state.isActive = false;
					state.message = error.message;
					reject(error);
				});
		});
	}

	/**
	 * Handle SSE events
	 */
	function handleEvent(eventType: string, data: unknown) {
		switch (eventType) {
			case 'search:started':
				state.phase = 'initializing';
				state.message = 'Search started...';
				state.percentComplete = 0;
				break;

			case 'search:progress': {
				const progress = data as SearchProgressUpdate;
				state.phase = progress.phase;
				state.message = progress.message;
				state.percentComplete = progress.percentComplete;
				state.details = progress.details;
				break;
			}

			case 'search:completed':
				state.isActive = false;
				state.phase = 'complete';
				state.percentComplete = 100;
				break;

			case 'search:error':
				state.isActive = false;
				state.phase = 'error';
				state.message = (data as { error?: string }).error || 'Search failed';
				break;
		}
	}

	/**
	 * Cancel the search
	 */
	function cancel() {
		if (eventSource) {
			eventSource.close();
			eventSource = null;
		}
		state.isActive = false;
	}

	/**
	 * Reset the store
	 */
	function reset() {
		cancel();
		state = {
			isActive: false,
			phase: '',
			message: '',
			percentComplete: 0
		};
		results = null;
	}

	return {
		get state() {
			return state;
		},
		get results() {
			return results;
		},
		startSearch,
		cancel,
		reset
	};
}
