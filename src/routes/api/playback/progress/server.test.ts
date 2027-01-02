import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequest, createRequestEvent } from '../../../../test/api-helper.js';

const progressMock = vi.hoisted(() => ({
	getPlaybackProgress: vi.fn(),
	listSeriesProgress: vi.fn(),
	playbackFileExists: vi.fn(),
	savePlaybackProgress: vi.fn(),
	clearPlaybackProgress: vi.fn()
}));

vi.mock('#lib/server/playback/progress.js', () => progressMock);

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

const { GET, POST, DELETE } = await import('./+server');

const URL_BASE = 'http://localhost/api/playback/progress';

async function call(
	method: 'GET' | 'POST' | 'DELETE',
	body: unknown,
	url: string,
	auth: 'admin' | 'user' | false = 'user'
): Promise<Response> {
	const request = createRequest(method, body, { url });
	const handler = method === 'GET' ? GET : method === 'DELETE' ? DELETE : POST;
	return await handler(createRequestEvent(request, {}, { auth }) as never);
}

beforeEach(() => {
	progressMock.clearPlaybackProgress.mockReset();
	progressMock.getPlaybackProgress.mockReset();
	progressMock.listSeriesProgress.mockReset();
	progressMock.playbackFileExists.mockReset();
	progressMock.savePlaybackProgress.mockReset();
});

describe('GET/POST /api/playback/progress', () => {
	it('requires a signed-in user', async () => {
		expect((await call('GET', undefined, `${URL_BASE}?kind=movie&fileId=mf`, false)).status).toBe(
			401
		);
		expect(
			(
				await call(
					'POST',
					{ kind: 'movie', fileId: 'mf', positionSec: 1, durationSec: 100 },
					URL_BASE,
					false
				)
			).status
		).toBe(401);
	});

	it('rejects a GET without kind/fileId', async () => {
		const res = await call('GET', undefined, URL_BASE);
		expect(res.status).toBe(400);
	});

	it('returns the stored progress or null', async () => {
		progressMock.getPlaybackProgress.mockResolvedValueOnce(null);
		const empty = await call('GET', undefined, `${URL_BASE}?fileId=mf-1`);
		expect(empty.status).toBe(200);
		expect((await empty.json()).progress).toBeNull();

		progressMock.getPlaybackProgress.mockResolvedValueOnce({
			kind: 'movie',
			fileId: 'mf-1',
			positionSec: 120,
			durationSec: 3600,
			completed: false,
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		const found = await call('GET', undefined, `${URL_BASE}?kind=movie&fileId=mf-1`);
		expect((await found.json()).progress).toMatchObject({ positionSec: 120, completed: false });
	});

	it('lists every episode watch row of a series for the signed-in user', async () => {
		progressMock.listSeriesProgress.mockResolvedValueOnce([
			{
				kind: 'episode',
				fileId: 'ef-1',
				positionSec: 600,
				durationSec: 3000,
				completed: false,
				updatedAt: '2026-01-01T00:00:00.000Z'
			},
			{
				kind: 'episode',
				fileId: 'ef-2',
				positionSec: 3000,
				durationSec: 3000,
				completed: true,
				updatedAt: '2026-01-02T00:00:00.000Z'
			}
		]);
		const res = await call('GET', undefined, `${URL_BASE}?seriesId=show-1`);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.items).toHaveLength(2);
		expect(body.items[1]).toMatchObject({ fileId: 'ef-2', completed: true });
		expect(progressMock.listSeriesProgress).toHaveBeenCalledWith('test-user-user', 'show-1');
		expect(progressMock.getPlaybackProgress).not.toHaveBeenCalled();
	});

	it('validates the report body and rejects unknown files', async () => {
		const bad = await call('POST', { fileId: 'mf', positionSec: -1 }, URL_BASE);
		expect(bad.status).toBe(400);

		progressMock.playbackFileExists.mockResolvedValueOnce(false);
		const ghost = await call(
			'POST',
			{ kind: 'movie', fileId: 'mf', positionSec: 10, durationSec: 100 },
			URL_BASE
		);
		expect(ghost.status).toBe(404);
		expect((await ghost.json()).code).toBe('FILE_NOT_FOUND');
	});

	it('saves a report and returns the stored row plus stale flag', async () => {
		progressMock.playbackFileExists.mockResolvedValueOnce(true);
		progressMock.savePlaybackProgress.mockResolvedValueOnce({
			progress: {
				kind: 'movie',
				fileId: 'mf-1',
				positionSec: 90,
				durationSec: 3600,
				completed: false,
				updatedAt: '2026-01-01T00:00:00.000Z'
			},
			stale: false
		});
		const res = await call(
			'POST',
			{
				kind: 'movie',
				fileId: 'mf-1',
				positionSec: 90,
				durationSec: 3600,
				clientSessionId: 'client-a',
				seq: 2
			},
			URL_BASE
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.stale).toBe(false);
		expect(body.progress.positionSec).toBe(90);
		expect(progressMock.savePlaybackProgress).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ fileId: 'mf-1', seq: 2, clientSessionId: 'client-a' })
		);
	});

	it('clears only the signed-in user state for a file', async () => {
		progressMock.clearPlaybackProgress.mockResolvedValueOnce(undefined);
		const res = await call('DELETE', undefined, `${URL_BASE}?kind=movie&fileId=mf-1`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ cleared: true });
		expect(progressMock.clearPlaybackProgress).toHaveBeenCalledWith(
			'test-user-user',
			'movie',
			'mf-1'
		);

		expect((await call('DELETE', undefined, URL_BASE)).status).toBe(400);
		expect(
			(await call('DELETE', undefined, `${URL_BASE}?kind=movie&fileId=mf-1`, false)).status
		).toBe(401);
	});
});
