import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequestEvent } from '../../../../../test/api-helper';

const resolveConfiguredAcceleration = vi.hoisted(() => vi.fn());
const listGraphicsCards = vi.hoisted(() => vi.fn(async () => []));

vi.mock('#lib/server/settings/playback.js', () => ({ getPlaybackSettings: async () => ({}) }));
vi.mock('#lib/server/playback/hardware-accel.js', () => ({ resolveConfiguredAcceleration }));
vi.mock('#lib/server/playback/graphics-cards.js', () => ({ listGraphicsCards }));

const { GET } = await import('./+server');

const callGet = (auth: 'admin' | 'user' | false): Promise<Response> => {
	const request = new Request('http://localhost/api/settings/playback/graphics-cards');
	return Promise.resolve(GET(createRequestEvent(request, {}, { auth }) as any));
};

describe('GET /api/settings/playback/graphics-cards', () => {
	beforeEach(() => vi.clearAllMocks());

	it('is for admins only', async () => {
		expect((await callGet(false)).status).toBe(401);
		expect((await callGet('user')).status).toBe(403);
		expect(listGraphicsCards).not.toHaveBeenCalled();
	});

	it('names the card in use the way the list does', async () => {
		resolveConfiguredAcceleration.mockResolvedValueOnce({ encoder: 'nvenc', gpuIndex: 0 });
		expect((await (await callGet('admin')).json()).active).toEqual({ encoder: 'nvenc', id: '0' });
		const device = '/dev/dri/renderD128';
		resolveConfiguredAcceleration.mockResolvedValueOnce({ encoder: 'vaapi', device });
		expect((await (await callGet('admin')).json()).active).toEqual({
			encoder: 'vaapi',
			id: device
		});
		resolveConfiguredAcceleration.mockResolvedValueOnce(null);
		expect((await (await callGet('admin')).json()).active).toBeNull();
	});
});
