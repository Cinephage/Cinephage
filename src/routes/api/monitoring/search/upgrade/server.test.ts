import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequestEvent } from '../../../../../test/api-helper.js';
import { ValidationError } from '#lib/errors/index.js';

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis()
}));

vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger)
}));

const schedulerMock = vi.hoisted(() => ({ runUpgradeSearch: vi.fn() }));
const searchServiceMock = vi.hoisted(() => ({ searchForUpgrades: vi.fn() }));

vi.mock('#lib/server/monitoring/MonitoringScheduler.js', () => ({
	monitoringScheduler: schedulerMock
}));

vi.mock('#lib/server/monitoring/search/MonitoringSearchService.js', () => ({
	monitoringSearchService: searchServiceMock
}));

const { POST } = await import('./+server');

async function callPost(query = '', auth: 'admin' | 'user' | false = 'admin'): Promise<Response> {
	const request = new Request(`http://localhost/api/monitoring/search/upgrade${query}`, {
		method: 'POST'
	});
	return POST(createRequestEvent(request, {}, { auth }) as any);
}

const emptyResults = { summary: { searched: 0 }, items: [], upgradeDetails: [] };

beforeEach(() => {
	schedulerMock.runUpgradeSearch.mockReset();
	searchServiceMock.searchForUpgrades.mockReset().mockResolvedValue(emptyResults);
});

describe('POST /api/monitoring/search/upgrade', () => {
	it('is admin only', async () => {
		expect((await callPost('?dryRun=true', false)).status).toBe(401);
		expect((await callPost('?dryRun=true', 'user')).status).toBe(403);
		expect(searchServiceMock.searchForUpgrades).not.toHaveBeenCalled();
		expect(schedulerMock.runUpgradeSearch).not.toHaveBeenCalled();
	});

	it('previews the whole library when a dry run names no scope', async () => {
		const res = await callPost('?dryRun=true');

		expect(res.status).toBe(200);
		expect(searchServiceMock.searchForUpgrades).toHaveBeenCalledExactlyOnceWith({
			cutoffUnmetOnly: false,
			dryRun: true
		});
		expect(await res.json()).toMatchObject({ success: true, dryRun: true });
	});

	it('bounds a dry run with maxItems', async () => {
		await callPost('?dryRun=true&maxItems=25');

		expect(searchServiceMock.searchForUpgrades).toHaveBeenCalledExactlyOnceWith({
			maxItems: 25,
			cutoffUnmetOnly: false,
			dryRun: true
		});
	});

	it('previews the named movies only', async () => {
		await callPost('?dryRun=true&movieIds=movie-1,%20movie-2,');

		expect(searchServiceMock.searchForUpgrades).toHaveBeenCalledExactlyOnceWith({
			movieIds: ['movie-1', 'movie-2'],
			cutoffUnmetOnly: false,
			dryRun: true
		});
	});

	it('previews the episodes of the named series only', async () => {
		await callPost('?dryRun=true&seriesIds=series-1&maxItems=10');

		expect(searchServiceMock.searchForUpgrades).toHaveBeenCalledExactlyOnceWith({
			maxItems: 10,
			seriesIds: ['series-1'],
			cutoffUnmetOnly: false,
			dryRun: true
		});
	});

	it('accepts the largest scope', async () => {
		const ids = Array.from({ length: 100 }, (_, index) => `series-${index}`);

		await callPost(`?dryRun=true&maxItems=500&seriesIds=${ids.join(',')}`);

		expect(searchServiceMock.searchForUpgrades).toHaveBeenCalledExactlyOnceWith({
			maxItems: 500,
			seriesIds: ids,
			cutoffUnmetOnly: false,
			dryRun: true
		});
	});

	it.each([
		['maxItems=0'],
		['maxItems=501'],
		['maxItems=2.5'],
		['maxItems=many'],
		['movieIds='],
		['seriesIds=,%20,'],
		[`movieIds=${Array.from({ length: 101 }, (_, index) => `movie-${index}`).join(',')}`],
		['movieIds=movie-1&seriesIds=series-1']
	])('refuses %s with 400, without searching', async (query) => {
		const refusal = callPost(`?dryRun=true&${query}`);

		await expect(refusal).rejects.toBeInstanceOf(ValidationError);
		await expect(refusal).rejects.toMatchObject({ statusCode: 400 });
		expect(searchServiceMock.searchForUpgrades).not.toHaveBeenCalled();
	});

	it.each([['maxItems=5'], ['dryRun=True&maxItems=5'], ['dryRun=1&movieIds=movie-1']])(
		'refuses a scope that is not a dry run (%s) and starts no real search',
		async (query) => {
			await expect(callPost(`?${query}`)).rejects.toMatchObject({
				statusCode: 400,
				message: 'maxItems, movieIds and seriesIds need dryRun=true'
			});
			expect(schedulerMock.runUpgradeSearch).not.toHaveBeenCalled();
			expect(searchServiceMock.searchForUpgrades).not.toHaveBeenCalled();
		}
	);

	it('runs the real search through the scheduler when nothing is named', async () => {
		schedulerMock.runUpgradeSearch.mockResolvedValue({ itemsProcessed: 0 });

		const res = await callPost();

		expect(res.status).toBe(200);
		expect(schedulerMock.runUpgradeSearch).toHaveBeenCalledExactlyOnceWith();
		expect(searchServiceMock.searchForUpgrades).not.toHaveBeenCalled();
	});

	it('reports a failed dry run as 500', async () => {
		searchServiceMock.searchForUpgrades.mockRejectedValue(new Error('indexers unreachable'));

		const res = await callPost('?dryRun=true&maxItems=5');

		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({
			success: false,
			error: 'Failed to run upgrade search',
			message: 'indexers unreachable'
		});
	});
});
