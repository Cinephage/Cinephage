import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSearchProgress } from './searchProgress.svelte.js';

/** A finished search stream reporting the given release. */
const done = (releaseName: string) =>
	new Response(
		`event: search:completed\ndata: ${JSON.stringify({ success: true, releaseName })}\n\n`
	);
const busy = () =>
	new Response(JSON.stringify({ success: false, error: 'A search is already in progress' }), {
		status: 409
	});

describe('createSearchProgress', () => {
	const fetchMock = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal('fetch', fetchMock);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		fetchMock.mockReset();
	});

	it('starts a second search when the first one is done', async () => {
		let finishFirst: (response: Response) => void = () => {};
		fetchMock
			.mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
			.mockResolvedValueOnce(done('second'));
		const progress = createSearchProgress();

		// Read the results and reset, as the pages do.
		const run = async (url: string) => {
			await progress.startSearch(url);
			const name = progress.results?.releaseName;
			progress.reset();
			return name;
		};
		const first = run('/first');
		const second = run('/second');
		await vi.advanceTimersByTimeAsync(1_000);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		finishFirst(done('first'));
		await vi.advanceTimersByTimeAsync(10);
		await expect(first).resolves.toBe('first');
		await expect(second).resolves.toBe('second');
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/first', '/second']);
	});

	it('goes on with the next search after one failed', async () => {
		fetchMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(done('second'));
		const progress = createSearchProgress();

		const first = expect(progress.startSearch('/first')).rejects.toThrow('offline');
		const second = progress.startSearch('/second');
		await vi.advanceTimersByTimeAsync(10);
		await first;
		await expect(second).resolves.toMatchObject({ releaseName: 'second' });
	});

	it('waits while the server is busy when asked to', async () => {
		fetchMock
			.mockResolvedValueOnce(busy())
			.mockResolvedValueOnce(busy())
			.mockResolvedValueOnce(done('later'));
		const progress = createSearchProgress();

		const search = progress.startSearch('/series', undefined, { waitWhileBusy: true });
		await vi.advanceTimersByTimeAsync(10);
		expect(progress.state.message).toBe('Waiting for another search to finish...');
		await vi.advanceTimersByTimeAsync(6_000);
		await expect(search).resolves.toMatchObject({ releaseName: 'later' });
	});

	it('reports a busy server otherwise', async () => {
		fetchMock.mockResolvedValueOnce(busy());
		const progress = createSearchProgress();

		const search = expect(progress.startSearch('/movie')).rejects.toThrow('already in progress');
		await vi.advanceTimersByTimeAsync(10);
		await search;
	});
});
