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

const libraryMock = vi.hoisted(() => ({ generateLibraryTrickplay: vi.fn() }));

vi.mock('#lib/server/playback/trickplay-library.js', () => libraryMock);

const { POST } = await import('./+server');

async function callPost(query = '', auth: 'admin' | 'user' | false = 'admin'): Promise<Response> {
	const request = new Request(`http://localhost/api/playback/trickplay/generate${query}`, {
		method: 'POST'
	});
	return POST(createRequestEvent(request, {}, { auth }) as any);
}

beforeEach(() => {
	libraryMock.generateLibraryTrickplay.mockReset();
});

describe('POST /api/playback/trickplay/generate', () => {
	it('is admin only', async () => {
		expect((await callPost('', false)).status).toBe(401);
		expect((await callPost('', 'user')).status).toBe(403);
		expect(libraryMock.generateLibraryTrickplay).not.toHaveBeenCalled();
	});

	it('runs the library backfill and exposes counts the task runner summarizes', async () => {
		libraryMock.generateLibraryTrickplay.mockResolvedValue({
			success: true,
			total: 4,
			generated: 2,
			skipped: 2,
			failed: 0,
			errors: []
		});
		const res = await callPost();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			success: true,
			itemsProcessed: 4,
			updated: 2,
			total: 4,
			generated: 2,
			skipped: 2,
			failed: 0
		});
		expect(libraryMock.generateLibraryTrickplay).toHaveBeenCalledWith({ force: false });
	});

	it('passes the force flag and reports failures', async () => {
		libraryMock.generateLibraryTrickplay.mockResolvedValue({
			success: true,
			total: 1,
			generated: 0,
			skipped: 0,
			failed: 1,
			errors: [{ kind: 'movie', fileId: 'file-1', error: 'boom' }]
		});
		const res = await callPost('?force=true');
		expect(res.status).toBe(200);
		expect((await res.json()).failed).toBe(1);
		expect(libraryMock.generateLibraryTrickplay).toHaveBeenCalledWith({ force: true });

		libraryMock.generateLibraryTrickplay.mockRejectedValueOnce(new Error('db down'));
		const failed = await callPost();
		expect(failed.status).toBe(500);
		expect(await failed.json()).toEqual({ success: false, error: 'db down' });
	});
});
