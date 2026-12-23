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
		tempDir: '',
		trickplayEnabled: true,
		trickplayIntervalSec: 10,
		trickplayWidth: 320
	}))
}));

const mockAcceleration = vi.hoisted(() =>
	vi.fn(async (): Promise<{ encoder: 'nvenc'; gpuIndex: number } | null> => null)
);

vi.mock('#lib/server/playback/hardware-accel.js', () => ({
	resolveTranscodeAcceleration: mockAcceleration
}));

vi.mock('#lib/server/playback/ffmpeg.js', () => ({
	getFfmpegCapabilities: vi.fn(async () => ({
		available: true,
		version: '7.1-test',
		path: 'ffmpeg'
	})),
	getFfmpegPath: vi.fn(() => 'ffmpeg')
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

	it('reports software transcoding when no graphics card works', async () => {
		const res = await callGet('user');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.features.hardwareAcceleration).toBe(false);
		expect(body.features.videoEncoder).toBe('software');
		expect(mockAcceleration).toHaveBeenCalled();
	});

	it('reports hardware acceleration when the probe resolves an encoder', async () => {
		mockAcceleration.mockResolvedValueOnce({ encoder: 'nvenc', gpuIndex: 1 });
		const res = await callGet('user');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.features.hardwareAcceleration).toBe(true);
		expect(body.features.videoEncoder).toBe('nvenc');
	});

	it('reports all modes, ffmpeg availability and the built-in profiles', async () => {
		const res = await callGet('user');
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.protocolVersions).toEqual(['v1']);
		expect(body.modes).toEqual(['direct', 'remux', 'transcode']);
		expect(typeof body.features.ffmpeg).toBe('boolean');
		expect(body.features.remux).toBe(body.features.ffmpeg);
		expect(body.features.transcode).toBe(body.features.ffmpeg);
		expect(body.features.enabled).toBe(true);
		expect(body.features.maxConcurrentJobs).toBe(2);
		expect(body.features.chapters).toBe(true);
		expect(body.features.trickplay).toBe(true);
		expect(body.profiles.map((profile: { id: string }) => profile.id)).toEqual([
			'web',
			'webos',
			'android'
		]);
		expect(typeof body.serverTime).toBe('string');
	});
});
