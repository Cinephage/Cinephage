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

import { removeQueueItemFromArr, removeQueueItemsFromArr } from './queueWrite';

describe('removeQueueItemFromArr', () => {
	beforeEach(() => {
		getEntityIdForArrIdMock.mockReset();
		loggerWarnMock.mockReset();
	});

	it('does nothing for an id that does not resolve to a queue item', async () => {
		getEntityIdForArrIdMock.mockResolvedValue(undefined);
		const fetchMock = vi.fn();

		await removeQueueItemFromArr(fetchMock, 42, {});

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('deletes the resolved queue item through the real route, defaulting removeFromClient to true', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('queue-item-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

		await removeQueueItemFromArr(fetchMock, 42, {});

		expect(fetchMock).toHaveBeenCalledWith(
			'/api/queue/queue-item-1?removeFromClient=true',
			expect.objectContaining({ method: 'DELETE' })
		);
	});

	it('forwards removeFromClient=false and blocklist=true', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('queue-item-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

		await removeQueueItemFromArr(fetchMock, 42, { removeFromClient: false, blocklist: true });

		const calledUrl = new URL(fetchMock.mock.calls[0][0], 'http://test');
		expect(calledUrl.searchParams.get('removeFromClient')).toBe('false');
		expect(calledUrl.searchParams.get('blocklist')).toBe('true');
	});

	it('does not throw or warn when the real route 404s (already removed)', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('queue-item-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));

		await expect(removeQueueItemFromArr(fetchMock, 42, {})).resolves.toBeUndefined();
		expect(loggerWarnMock).not.toHaveBeenCalled();
	});

	it('logs a warning but does not throw when the real route fails for another reason', async () => {
		getEntityIdForArrIdMock.mockResolvedValue('queue-item-1');
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));

		await expect(removeQueueItemFromArr(fetchMock, 42, {})).resolves.toBeUndefined();
		expect(loggerWarnMock).toHaveBeenCalledWith(
			expect.objectContaining({ arrId: 42, queueId: 'queue-item-1', status: 500 }),
			expect.any(String)
		);
	});
});

describe('removeQueueItemsFromArr', () => {
	beforeEach(() => {
		getEntityIdForArrIdMock.mockReset();
	});

	it('removes every id in the batch, skipping ones that do not resolve', async () => {
		getEntityIdForArrIdMock.mockImplementation(async (_type: string, arrId: number) =>
			arrId === 2 ? undefined : `queue-item-${arrId}`
		);
		const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

		await removeQueueItemsFromArr(fetchMock, [1, 2, 3], {});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock).toHaveBeenNthCalledWith(
			1,
			'/api/queue/queue-item-1?removeFromClient=true',
			expect.objectContaining({ method: 'DELETE' })
		);
		expect(fetchMock).toHaveBeenNthCalledWith(
			2,
			'/api/queue/queue-item-3?removeFromClient=true',
			expect.objectContaining({ method: 'DELETE' })
		);
	});
});
