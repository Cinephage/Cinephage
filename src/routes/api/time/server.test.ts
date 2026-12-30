import { describe, expect, it } from 'vitest';
import { createRequestEvent } from '../../../test/api-helper.js';

const { GET } = await import('./+server.js');

function event(auth: 'admin' | 'user' | false) {
	const request = new Request('http://localhost/api/time', { method: 'GET' });
	return createRequestEvent(request, {}, { auth, url: 'http://localhost/api/time' }) as never;
}

describe('GET /api/time', () => {
	it('returns server receive and respond epoch milliseconds', async () => {
		const res = await GET(event('user'));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { receiveTime: number; respondTime: number };
		expect(typeof body.receiveTime).toBe('number');
		expect(typeof body.respondTime).toBe('number');
		expect(body.respondTime).toBeGreaterThanOrEqual(body.receiveTime);
	});

	it('rejects unauthenticated callers', async () => {
		expect((await GET(event(false))).status).toBe(401);
	});
});
