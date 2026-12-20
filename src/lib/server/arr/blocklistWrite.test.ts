import { describe, expect, it, vi, beforeEach } from 'vitest';

const getEntityIdForArrIdMock = vi.hoisted(() => vi.fn());
const loggerWarnMock = vi.hoisted(() => vi.fn());

vi.mock('./ArrIdMappingService.js', () => ({
	getEntityIdForArrId: getEntityIdForArrIdMock
}));
vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({
		warn: loggerWarnMock,
		error: vi.fn(),
		info: vi.fn(),
		debug: vi.fn()
	})
}));

import { removeBlocklistItemsFromArr } from './blocklistWrite';

describe('removeBlocklistItemsFromArr', () => {
	beforeEach(() => {
		getEntityIdForArrIdMock.mockReset();
		loggerWarnMock.mockReset();
	});

	it('does nothing when no id resolves to a real blocklist entry', async () => {
		getEntityIdForArrIdMock.mockResolvedValue(undefined);
		const fetchMock = vi.fn();

		await removeBlocklistItemsFromArr(fetchMock, [1, 2]);

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('resolves ids and makes a single bulk call to the real route', async () => {
		getEntityIdForArrIdMock.mockImplementation(async (_type: string, arrId: number) =>
			arrId === 2 ? undefined : `blocklist-${arrId}`
		);
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

		await removeBlocklistItemsFromArr(fetchMock, [1, 2, 3]);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			'/api/settings/blocklist',
			expect.objectContaining({
				method: 'DELETE',
				body: JSON.stringify({ ids: ['blocklist-1', 'blocklist-3'] })
			})
		);
	});

	it('logs a warning but does not throw when the real route fails', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('blocklist-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));

		await expect(removeBlocklistItemsFromArr(fetchMock, [1])).resolves.toBeUndefined();
		expect(loggerWarnMock).toHaveBeenCalledWith(
			expect.objectContaining({ status: 500, count: 1 }),
			expect.any(String)
		);
	});
});
