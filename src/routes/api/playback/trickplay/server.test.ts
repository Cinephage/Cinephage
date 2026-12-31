import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequestEvent } from '../../../../test/api-helper.js';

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

const resolverMock = vi.hoisted(() => ({
	resolveLocalLibraryFile: vi.fn(),
	isStreamShortcut: vi.fn()
}));

vi.mock('#lib/server/library/local-file-resolver.js', () => resolverMock);

const serviceMock = vi.hoisted(() => ({ getTrickplay: vi.fn() }));
const getServiceMock = vi.hoisted(() => vi.fn(() => serviceMock));

vi.mock('#lib/server/playback/trickplay.js', () => ({
	getTrickplayService: getServiceMock
}));

vi.mock('#lib/server/db/index.js', async () => {
	const { createTestDb } = await import('../../../../test/db-helper.js');
	return createTestDb();
});

const { GET } = await import('./+server');

async function callGet(query: string, auth: 'admin' | 'user' | false = 'user'): Promise<Response> {
	const request = new Request(`http://localhost/api/playback/trickplay${query}`);
	return GET(createRequestEvent(request, {}, { auth }) as any);
}

const FILE = {
	kind: 'movie',
	fileId: 'file-1',
	relativePath: 'Film.mkv',
	absolutePath: '/movies/Film.mkv',
	size: 100,
	contentType: 'video/x-matroska',
	mediaInfo: null
};

const INFO = {
	available: true,
	state: 'ready',
	intervalSec: 10,
	tileWidth: 320,
	tileHeight: 180,
	columns: 10,
	rows: 10,
	tileCount: 100,
	durationSec: 1000,
	sheets: [
		{
			index: 0,
			url: '/api/playback/trickplay/movie/file-1/sprite_000.jpg',
			firstTile: 0,
			tileCount: 100
		}
	]
};

beforeEach(() => {
	resolverMock.resolveLocalLibraryFile.mockReset();
	resolverMock.isStreamShortcut.mockReset();
	resolverMock.isStreamShortcut.mockReturnValue(false);
	serviceMock.getTrickplay.mockReset();
	getServiceMock.mockClear();
});

describe('GET /api/playback/trickplay', () => {
	it('requires a signed-in user', async () => {
		expect((await callGet('?fileId=file-1', false)).status).toBe(401);
	});

	it('requires kind and fileId', async () => {
		expect((await callGet('')).status).toBe(400);
		expect((await callGet('?kind=book&fileId=file-1')).status).toBe(400);
	});

	it('returns 404 for an unknown file and 409 for a .strm shortcut', async () => {
		resolverMock.resolveLocalLibraryFile.mockResolvedValueOnce(null);
		expect((await callGet('?kind=movie&fileId=missing')).status).toBe(404);

		resolverMock.resolveLocalLibraryFile.mockResolvedValueOnce({
			...FILE,
			relativePath: 'Film.strm'
		});
		resolverMock.isStreamShortcut.mockReturnValueOnce(true);
		const strm = await callGet('?kind=movie&fileId=file-1');
		expect(strm.status).toBe(409);
		expect((await strm.json()).code).toBe('NOT_LOCAL_FILE');
	});

	it('serves trickplay metadata for a viewer', async () => {
		resolverMock.resolveLocalLibraryFile.mockResolvedValue(FILE);
		serviceMock.getTrickplay.mockResolvedValue(INFO);
		const res = await callGet('?kind=movie&fileId=file-1');
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(await res.json()).toEqual(INFO);
		expect(resolverMock.resolveLocalLibraryFile).toHaveBeenCalledWith('movie', 'file-1');
		expect(serviceMock.getTrickplay).toHaveBeenCalledWith(FILE);
	});

	it('maps unexpected failures to a 500', async () => {
		resolverMock.resolveLocalLibraryFile.mockRejectedValue(new Error('db down'));
		const res = await callGet('?kind=movie&fileId=file-1');
		expect(res.status).toBe(500);
		expect((await res.json()).code).toBe('TRICKPLAY_FAILED');
	});
});
