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

vi.mock('#lib/server/settings/playback.js', () => ({
	getPlaybackSettings: vi.fn(async () => ({
		enabled: true,
		maxConcurrentJobs: 2,
		threadsPerJob: 0,
		idleTimeoutSec: 60,
		maxBitrateMbps: 0,
		tempDir: ''
	}))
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

	it('reports all modes, ffmpeg availability and the built-in profiles', async () => {
		const res = await callGet('user');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.protocolVersions).toEqual(['v1']);
		expect(body.modes).toEqual(['direct', 'remux', 'transcode']);
		expect(body.features.hardwareAcceleration).toBe(false);
		expect(typeof body.features.ffmpeg).toBe('boolean');
		expect(body.features.remux).toBe(body.features.ffmpeg);
		expect(body.features.transcode).toBe(body.features.ffmpeg);
		expect(body.features.enabled).toBe(true);
		expect(body.features.maxConcurrentJobs).toBe(2);
		expect(body.profiles.map((profile: { id: string }) => profile.id)).toEqual([
			'web',
			'webos',
			'android'
		]);
		expect(typeof body.serverTime).toBe('string');
	});
});
