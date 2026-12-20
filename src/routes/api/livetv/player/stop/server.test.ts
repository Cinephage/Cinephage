import { beforeEach, describe, expect, it } from 'vitest';
import { callHandlerRaw, api } from '../../../../../test/api-helper.js';

const { getPlaySessionService } = await import('#lib/server/livetv/player/PlaySessionService.js');
const { POST } = await import('./+server');

beforeEach(() => {
	getPlaySessionService().clear();
});

describe('POST /api/livetv/player/stop', () => {
	it('requires authentication', async () => {
		const { status } = await api.post(POST, { sessionId: 'ps_x' }, { auth: false });
		expect(status).toBe(401);
	});

	it('rejects a missing sessionId', async () => {
		const { status } = await api.post(POST, {}, { auth: 'user' });
		expect(status).toBe(400);
	});

	it('stops the caller’s session and is idempotent for unknown ids', async () => {
		const service = getPlaySessionService();
		const session = service.create({
			userId: 'test-user-user',
			lineupItemId: 'item-1',
			ttlMs: 60_000
		});

		const { status } = await callHandlerRaw(
			POST,
			'POST',
			{ sessionId: session.id },
			{
				auth: 'user'
			}
		);
		expect(status).toBe(204);
		expect(service.get(session.id)).toBeNull();

		const again = await callHandlerRaw(
			POST,
			'POST',
			{ sessionId: 'ps_missing' },
			{
				auth: 'user'
			}
		);
		expect(again.status).toBe(204);
	});

	it('refuses to stop another user’s session', async () => {
		const service = getPlaySessionService();
		const session = service.create({
			userId: 'someone-else',
			lineupItemId: 'item-1',
			ttlMs: 60_000
		});

		const { status } = await callHandlerRaw(
			POST,
			'POST',
			{ sessionId: session.id },
			{
				auth: 'user'
			}
		);
		expect(status).toBe(403);
		expect(service.get(session.id)).not.toBeNull();
	});
});
