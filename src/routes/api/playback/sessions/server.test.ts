import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequest, createRequestEvent } from '../../../../test/api-helper.js';

const managerMock = vi.hoisted(() => ({ listSessions: vi.fn() }));
vi.mock('#lib/server/playback/manager.js', () => ({
	getPlaybackManager: () => managerMock
}));

const listingMock = vi.hoisted(() => ({ summarizeSessions: vi.fn() }));
vi.mock('#lib/server/playback/session-listing.js', () => listingMock);

const { GET } = await import('./+server');

const URL_BASE = 'http://localhost/api/playback/sessions';

async function call(auth: 'admin' | 'user' | false = 'admin'): Promise<Response> {
	const request = createRequest('GET', undefined, { url: URL_BASE });
	return await GET(createRequestEvent(request, {}, { auth }) as never);
}

const baseSession = {
	id: 'pb_1',
	userId: 'user-1',
	kind: 'movie' as const,
	fileId: 'mf-1',
	method: 'transcode' as const,
	startPositionSec: 30,
	durationSec: 3600,
	status: 'running' as const,
	error: null,
	createdAt: 100,
	lastAccessAt: 110
};

beforeEach(() => {
	managerMock.listSessions.mockReset();
	listingMock.summarizeSessions.mockReset();
});

describe('GET /api/playback/sessions', () => {
	it('requires an admin', async () => {
		expect((await call(false)).status).toBe(401);
		expect((await call('user')).status).toBe(403);
	});

	it('lists only active sessions with summaries', async () => {
		managerMock.listSessions.mockReturnValueOnce([
			baseSession,
			{ ...baseSession, id: 'pb_2', status: 'ended' },
			{ ...baseSession, id: 'pb_3', method: 'direct', status: 'idle' }
		]);
		listingMock.summarizeSessions.mockImplementationOnce(async (sessions) =>
			sessions.map((session: typeof baseSession) => ({
				...session,
				title: 'Arrival',
				subtitle: null
			}))
		);
		const res = await call('admin');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.sessions.map((s: { id: string }) => s.id)).toEqual(['pb_1', 'pb_3']);
		expect(body.sessions[0]).toMatchObject({ title: 'Arrival', method: 'transcode' });
	});

	it('reports store failures as 500', async () => {
		managerMock.listSessions.mockImplementationOnce(() => {
			throw new Error('boom');
		});
		const res = await call('admin');
		expect(res.status).toBe(500);
		expect((await res.json()).code).toBe('SESSIONS_FAILED');
	});
});
