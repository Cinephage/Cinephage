import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createRequestEvent } from '../../../../../../../test/api-helper.js';

const serviceMock = vi.hoisted(() => ({ readSheet: vi.fn() }));
const getServiceMock = vi.hoisted(() => vi.fn(() => serviceMock));

vi.mock('#lib/server/playback/trickplay.js', () => ({
	getTrickplayService: getServiceMock
}));

const { GET } = await import('./+server');

async function callGet(
	params: Record<string, string>,
	auth: 'admin' | 'user' | false = 'user'
): Promise<Response> {
	const request = new Request(
		'http://localhost/api/playback/trickplay/movie/file-1/sprite_000.jpg'
	);
	return GET(createRequestEvent(request, params, { auth }) as any);
}

beforeEach(() => {
	serviceMock.readSheet.mockReset();
});

describe('GET /api/playback/trickplay/<kind>/<fileId>/<sheet>', () => {
	it('requires a signed-in user', async () => {
		const res = await callGet({ kind: 'movie', fileId: 'file-1', sheet: 'sprite_000.jpg' }, false);
		expect(res.status).toBe(401);
	});

	it('rejects invalid kind, file id or sheet names before touching disk', async () => {
		expect(
			(await callGet({ kind: 'book', fileId: 'file-1', sheet: 'sprite_000.jpg' })).status
		).toBe(404);
		expect(
			(await callGet({ kind: 'movie', fileId: 'file-1', sheet: '../index.json' })).status
		).toBe(404);
		expect((await callGet({ kind: 'movie', fileId: '', sheet: 'sprite_000.jpg' })).status).toBe(
			404
		);
		expect(serviceMock.readSheet).not.toHaveBeenCalled();
	});

	it('returns 404 when the manifest does not list the sheet', async () => {
		serviceMock.readSheet.mockResolvedValue(null);
		const res = await callGet({ kind: 'movie', fileId: 'file-1', sheet: 'sprite_009.jpg' });
		expect(res.status).toBe(404);
	});

	it('serves a JPEG sprite sheet with private caching', async () => {
		serviceMock.readSheet.mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
		const res = await callGet({ kind: 'movie', fileId: 'file-1', sheet: 'sprite_000.jpg' });
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('image/jpeg');
		expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
		expect(res.headers.get('content-length')).toBe('4');
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(
			new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
		);
		expect(serviceMock.readSheet).toHaveBeenCalledWith('movie', 'file-1', 'sprite_000.jpg');
	});
});
