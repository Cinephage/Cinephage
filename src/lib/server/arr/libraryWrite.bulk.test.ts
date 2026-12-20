import { describe, expect, it, vi, beforeEach } from 'vitest';

const getEntityIdForArrIdMock = vi.hoisted(() => vi.fn());
const getOrAssignArrIdMock = vi.hoisted(() => vi.fn());
const buildMovieByArrIdMock = vi.hoisted(() => vi.fn());
const buildSeriesByArrIdMock = vi.hoisted(() => vi.fn());

vi.mock('./ArrIdMappingService.js', () => ({
	getEntityIdForArrId: getEntityIdForArrIdMock,
	getOrAssignArrId: getOrAssignArrIdMock
}));
vi.mock('./movies.js', () => ({
	buildMovieByArrId: buildMovieByArrIdMock
}));
vi.mock('./series.js', () => ({
	buildSeriesByArrId: buildSeriesByArrIdMock
}));

import {
	bulkUpdateMoviesFromArr,
	bulkDeleteMoviesFromArr,
	bulkUpdateSeriesFromArr,
	bulkDeleteSeriesFromArr
} from './libraryWrite';

describe('bulkUpdateMoviesFromArr', () => {
	beforeEach(() => {
		getEntityIdForArrIdMock.mockReset();
		buildMovieByArrIdMock.mockReset();
	});

	it('returns 404 when no id resolves to a real movie', async () => {
		getEntityIdForArrIdMock.mockResolvedValue(undefined);
		const fetchMock = vi.fn();

		const result = await bulkUpdateMoviesFromArr(fetchMock, [1, 2], { monitored: true });

		expect(result.status).toBe(404);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('returns 400 when no supported field is present', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('movie-1');
		const fetchMock = vi.fn();

		const result = await bulkUpdateMoviesFromArr(fetchMock, [1], { rootFolderPath: '/x' });

		expect(result.status).toBe(400);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('patches the real batch route once with every resolved id and returns the updated movies', async () => {
		getEntityIdForArrIdMock.mockImplementation(async (_type: string, arrId: number) =>
			arrId === 2 ? undefined : `movie-${arrId}`
		);
		const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
		buildMovieByArrIdMock.mockImplementation(async (arrId: number) =>
			arrId === 2 ? null : { id: arrId }
		);

		const result = await bulkUpdateMoviesFromArr(fetchMock, [1, 2, 3], { monitored: false });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			'/api/library/movies/batch',
			expect.objectContaining({
				method: 'PATCH',
				body: JSON.stringify({ movieIds: ['movie-1', 'movie-3'], updates: { monitored: false } })
			})
		);
		expect(result.ok).toBe(true);
		expect(result.body).toEqual([{ id: 1 }, { id: 3 }]);
	});
});

describe('bulkDeleteMoviesFromArr', () => {
	beforeEach(() => {
		getEntityIdForArrIdMock.mockReset();
	});

	it('returns 404 when no id resolves to a real movie', async () => {
		getEntityIdForArrIdMock.mockResolvedValue(undefined);
		const fetchMock = vi.fn();

		const result = await bulkDeleteMoviesFromArr(fetchMock, [1], {});

		expect(result.status).toBe(404);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('calls the real batch route once with removeFromLibrary=true', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('movie-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));

		const result = await bulkDeleteMoviesFromArr(fetchMock, [1], { deleteFiles: true });

		expect(fetchMock).toHaveBeenCalledWith(
			'/api/library/movies/batch',
			expect.objectContaining({
				method: 'DELETE',
				body: JSON.stringify({
					movieIds: ['movie-1'],
					removeFromLibrary: true,
					deleteFiles: true
				})
			})
		);
		expect(result.ok).toBe(true);
	});
});

describe('bulkUpdateSeriesFromArr', () => {
	beforeEach(() => {
		getEntityIdForArrIdMock.mockReset();
		buildSeriesByArrIdMock.mockReset();
	});

	it('patches the real series batch route once and returns the updated series', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('series-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
		buildSeriesByArrIdMock.mockImplementation(async (arrId: number) => ({ id: arrId }));

		const result = await bulkUpdateSeriesFromArr(fetchMock, [5], { monitored: true });

		expect(fetchMock).toHaveBeenCalledWith(
			'/api/library/series/batch',
			expect.objectContaining({
				method: 'PATCH',
				body: JSON.stringify({ seriesIds: ['series-1'], updates: { monitored: true } })
			})
		);
		expect(result.body).toEqual([{ id: 5 }]);
	});
});

describe('bulkDeleteSeriesFromArr', () => {
	beforeEach(() => {
		getEntityIdForArrIdMock.mockReset();
	});

	it('calls the real series batch route once with removeFromLibrary=true', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('series-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));

		const result = await bulkDeleteSeriesFromArr(fetchMock, [5], {});

		expect(fetchMock).toHaveBeenCalledWith(
			'/api/library/series/batch',
			expect.objectContaining({
				method: 'DELETE',
				body: JSON.stringify({
					seriesIds: ['series-1'],
					removeFromLibrary: true,
					deleteFiles: false
				})
			})
		);
		expect(result.ok).toBe(true);
	});
});
