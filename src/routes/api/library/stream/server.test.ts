import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequest, createRequestEvent } from '../../../../test/api-helper.js';

const mocks = vi.hoisted(() => ({
	addStreamOnlyTitle: vi.fn(),
	isStreamPlaceholderAvailable: vi.fn()
}));

vi.mock('#lib/server/library/stream-only.js', () => ({
	addStreamOnlyTitle: mocks.addStreamOnlyTitle
}));
vi.mock('#lib/server/streaming/stream-placeholders.js', () => ({
	isStreamPlaceholderAvailable: mocks.isStreamPlaceholderAvailable
}));

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis(),
	trace: vi.fn(),
	fatal: vi.fn()
}));
vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger),
	createRequestLogger: vi.fn(() => mockLogger)
}));

const { POST } = await import('./+server');

const URL = 'http://localhost/api/library/stream';

async function call(body: unknown, auth: 'admin' | 'user' | false = 'admin'): Promise<Response> {
	const request = createRequest('POST', body, { url: URL });
	return await POST(createRequestEvent(request, {}, { auth }) as never);
}

beforeEach(() => {
	mocks.addStreamOnlyTitle.mockReset().mockResolvedValue({
		mediaType: 'series',
		tmdbId: 77,
		created: false,
		seriesId: 'show-1',
		fileId: 'file-1',
		written: 1
	});
	mocks.isStreamPlaceholderAvailable.mockReset().mockResolvedValue(true);
});

describe('POST /api/library/stream', () => {
	it('keeps the whole-series stream when no episode scope is sent', async () => {
		const res = await call({ mediaType: 'series', tmdbId: 77 });
		expect(res.status).toBe(200);
		expect(mocks.addStreamOnlyTitle).toHaveBeenCalledWith('series', 77, undefined);
	});

	it('forwards an episode scope so one episode can be streamed on its own', async () => {
		const res = await call({
			mediaType: 'series',
			tmdbId: 77,
			episodes: [{ seasonNumber: 2, episodeNumber: 5 }]
		});
		expect(res.status).toBe(200);
		expect(mocks.addStreamOnlyTitle).toHaveBeenCalledWith(
			'series',
			77,
			expect.objectContaining({ episodes: [{ seasonNumber: 2, episodeNumber: 5 }] })
		);
	});

	it('rejects episode scopes on a movie', async () => {
		const res = await call({
			mediaType: 'movie',
			tmdbId: 5,
			episodes: [{ seasonNumber: 1, episodeNumber: 1 }]
		});
		expect(res.status).toBe(400);
		expect(mocks.addStreamOnlyTitle).not.toHaveBeenCalled();
	});

	it('requires an admin and a configured streaming backend', async () => {
		expect((await call({ mediaType: 'series', tmdbId: 77 }, 'user')).status).toBe(403);
		mocks.isStreamPlaceholderAvailable.mockResolvedValueOnce(false);
		expect((await call({ mediaType: 'series', tmdbId: 77 })).status).toBe(409);
	});
});
