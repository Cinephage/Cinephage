import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequestEvent } from '../../../../../../test/api-helper';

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

const managerMock = vi.hoisted(() => ({
	stop: vi.fn()
}));

vi.mock('#lib/server/playback/manager.js', () => ({
	getPlaybackManager: () => managerMock
}));

const { POST } = await import('./+server');

async function callStop(
	sessionId: string,
	auth: 'admin' | 'user' | false = 'user'
): Promise<Response> {
	const request = new Request(`http://localhost/api/playback/session/${sessionId}/stop`, {
		method: 'POST'
	});
	return POST(createRequestEvent(request, { sessionId }, { auth }) as any);
}

beforeEach(() => {
	managerMock.stop.mockReset();
});

describe('POST /api/playback/session/[sessionId]/stop', () => {
	it('requires a signed-in user', async () => {
		expect((await callStop('sess-1', false)).status).toBe(401);
	});

	it('stops the caller session and reports idempotently for a missing one', async () => {
		managerMock.stop.mockResolvedValueOnce('stopped');
		const stopped = await callStop('sess-1');
		expect(stopped.status).toBe(200);
		expect(await stopped.json()).toEqual({ ok: true, stopped: true });
		expect(managerMock.stop).toHaveBeenCalledWith('sess-1', 'test-user-user');

		managerMock.stop.mockResolvedValueOnce('missing');
		const missing = await callStop('sess-1');
		expect(missing.status).toBe(200);
		expect(await missing.json()).toEqual({ ok: true, stopped: false });
	});

	it('refuses to stop another user session', async () => {
		managerMock.stop.mockResolvedValueOnce('forbidden');
		const res = await callStop('sess-1');
		expect(res.status).toBe(403);
		expect((await res.json()).code).toBe('FORBIDDEN');
	});
});
