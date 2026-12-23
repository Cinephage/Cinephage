import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../../../test/api-helper.js';

const getChannelById = vi.hoisted(() => vi.fn());

vi.mock('#lib/server/livetv/lineup/index.js', () => ({
	channelLineupService: { getChannelById }
}));

const { getPlaySessionService } = await import('#lib/server/livetv/player/PlaySessionService.js');
const { verifyLivePlayToken } = await import('#lib/server/livetv/player/play-token.js');
const { POST } = await import('./+server');

interface PlayResponse {
	sessionId: string;
	channelId: string;
	mode: string;
	url: string;
	expiresAt: string;
}

beforeEach(() => {
	getPlaySessionService().clear();
	getChannelById.mockReset();
});

describe('POST /api/livetv/player/play', () => {
	it('requires authentication', async () => {
		const { status } = await api.post(POST, { channelId: 'item-1' }, { auth: false });
		expect(status).toBe(401);
	});

	it('rejects a missing channelId', async () => {
		const { status } = await api.post(POST, {}, { auth: 'user' });
		expect(status).toBe(400);
	});

	it('answers 404 when the channel is not in the lineup', async () => {
		getChannelById.mockResolvedValue(null);
		const { status } = await api.post(POST, { channelId: 'missing' }, { auth: 'user' });
		expect(status).toBe(404);
	});

	it('opens a session and returns a signed HLS playback URL', async () => {
		getChannelById.mockResolvedValue({ id: 'item-1' });
		const { status, data } = await api.post<PlayResponse>(
			POST,
			{ channelId: 'item-1' },
			{ auth: 'user' }
		);

		expect(status).toBe(200);
		expect(data.channelId).toBe('item-1');
		expect(data.mode).toBe('hls');
		expect('keepaliveSeconds' in data).toBe(false);
		expect(Number.isNaN(Date.parse(data.expiresAt))).toBe(false);

		// No host: a TV may not know the name set for exports.
		expect(data.url).toMatch(/^\/api\//);
		const url = new URL(data.url, 'http://tv.test');
		expect(url.pathname).toBe('/api/livetv/stream/item-1/index.m3u8');
		expect(url.searchParams.get('format')).toBe('hls');

		const token = url.searchParams.get('token');
		const verdict = verifyLivePlayToken(token);
		expect(verdict.valid).toBe(true);
		if (verdict.valid) {
			expect(verdict.payload).toMatchObject({
				userId: 'test-user-user',
				lineupItemId: 'item-1',
				sessionId: data.sessionId
			});
		}

		const session = getPlaySessionService().get(data.sessionId);
		expect(session).toMatchObject({ userId: 'test-user-user', lineupItemId: 'item-1' });
	});
});
