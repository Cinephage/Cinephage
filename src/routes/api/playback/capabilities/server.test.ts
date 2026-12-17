import { describe, it, expect, vi } from 'vitest';
import { createRequestEvent } from '../../../../test/api-helper';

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

const { GET } = await import('./+server');

async function callGet(auth: 'admin' | 'user' | false): Promise<Response> {
	const request = new Request('http://localhost/api/playback/capabilities');
	return GET(createRequestEvent(request, {}, { auth }) as any);
}

describe('GET /api/playback/capabilities', () => {
	it('requires a signed-in user', async () => {
		expect((await callGet(false)).status).toBe(401);
	});

	it('reports direct-only modes and the built-in profiles', async () => {
		const res = await callGet('user');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.protocolVersions).toEqual(['v1']);
		expect(body.modes).toEqual(['direct']);
		expect(body.features).toEqual({ remux: false, transcode: false, hardwareAcceleration: false });
		expect(body.profiles.map((profile: { id: string }) => profile.id)).toEqual([
			'web',
			'webos',
			'android'
		]);
		expect(typeof body.serverTime).toBe('string');
	});
});
