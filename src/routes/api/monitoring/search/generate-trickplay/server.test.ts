import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequestEvent } from '../../../../../test/api-helper.js';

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

const schedulerMock = vi.hoisted(() => ({ runTrickplayGenerate: vi.fn() }));

vi.mock('#lib/server/monitoring/MonitoringScheduler.js', () => ({
	monitoringScheduler: schedulerMock
}));

const { POST } = await import('./+server');

async function callPost(auth: 'admin' | 'user' | false = 'admin'): Promise<Response> {
	const request = new Request('http://localhost/api/monitoring/search/generate-trickplay', {
		method: 'POST'
	});
	return POST(createRequestEvent(request, {}, { auth }) as any);
}

beforeEach(() => {
	schedulerMock.runTrickplayGenerate.mockReset();
});

describe('POST /api/monitoring/search/generate-trickplay', () => {
	it('is admin only', async () => {
		expect((await callPost(false)).status).toBe(401);
		expect((await callPost('user')).status).toBe(403);
		expect(schedulerMock.runTrickplayGenerate).not.toHaveBeenCalled();
	});

	it('runs the scheduled task through the scheduler and returns its result', async () => {
		const result = {
			taskType: 'generate-trickplay',
			itemsProcessed: 4,
			itemsGrabbed: 2,
			errors: 0,
			executedAt: new Date('2026-12-18T00:00:00.000Z')
		};
		schedulerMock.runTrickplayGenerate.mockResolvedValue(result);

		const res = await callPost();

		expect(res.status).toBe(200);
		expect(schedulerMock.runTrickplayGenerate).toHaveBeenCalledTimes(1);
		expect(await res.json()).toMatchObject({
			success: true,
			message: 'Trickplay previews generated',
			result: {
				taskType: 'generate-trickplay',
				itemsProcessed: 4,
				itemsGrabbed: 2,
				errors: 0
			}
		});
	});

	it('reports scheduler failures as 500', async () => {
		schedulerMock.runTrickplayGenerate.mockRejectedValue(new Error('already running'));

		const res = await callPost();

		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({
			success: false,
			error: 'Failed to generate trickplay previews',
			message: 'already running'
		});
	});
});
