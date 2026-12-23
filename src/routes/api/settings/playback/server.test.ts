import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { createRequest, createRequestEvent } from '../../../../test/api-helper';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	}
}));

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

const { GET, PUT } = await import('./+server');
const { invalidatePlaybackSettingsCache } = await import('#lib/server/settings/playback.js');

async function callGet(auth: 'admin' | 'user' | false = 'admin'): Promise<Response> {
	const request = new Request('http://localhost/api/settings/playback');
	return GET(createRequestEvent(request, {}, { auth }) as any);
}

async function callPut(body: unknown, auth: 'admin' | 'user' = 'admin'): Promise<Response> {
	const request = createRequest('PUT', body, { url: 'http://localhost/api/settings/playback' });
	return PUT(createRequestEvent(request, {}, { auth }) as any);
}

beforeEach(() => {
	clearTestDb(testDb);
	invalidatePlaybackSettingsCache();
});

afterAll(() => {
	destroyTestDb(testDb);
});

describe('/api/settings/playback', () => {
	it('requires an admin', async () => {
		expect((await callGet(false)).status).toBe(401);
		expect((await callGet('user')).status).toBe(403);
		expect((await callPut({}, 'user')).status).toBe(403);
	});

	it('returns defaults and the resolved temp directory', async () => {
		const res = await callGet();
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({
			success: true,
			enabled: true,
			maxConcurrentJobs: 1,
			threadsPerJob: 0,
			idleTimeoutSec: 60,
			maxEncodeAheadSec: 60,
			transcodeAcceleration: 'auto',
			transcodeGpuIndex: 0,
			transcodeVaapiDevice: '',
			transcodeHardwareDecode: true,
			transcodeHardwareTonemap: true,
			transcodeQuality: 'balanced',
			adaptiveBitrate: 'auto',
			trickplayEnabled: true,
			trickplayIntervalSec: 10,
			trickplayWidth: 320,
			maxBitrateMbps: 0,
			tempDir: ''
		});
		expect(typeof body.resolvedTempDir).toBe('string');
		expect(body.resolvedTempDir.endsWith('transcode')).toBe(true);
		expect(typeof body.resolvedTrickplayDir).toBe('string');
		expect(body.resolvedTrickplayDir.endsWith('trickplay')).toBe(true);
	});

	it('persists a full settings update and serves it back', async () => {
		const update = {
			enabled: true,
			maxConcurrentJobs: 2,
			threadsPerJob: 3,
			idleTimeoutSec: 120,
			maxEncodeAheadSec: 90,
			transcodeAcceleration: 'vaapi',
			transcodeGpuIndex: 1,
			transcodeVaapiDevice: '/dev/dri/renderD129',
			transcodeHardwareDecode: false,
			transcodeHardwareTonemap: false,
			transcodeQuality: 'high',
			adaptiveBitrate: 'on',
			trickplayEnabled: false,
			trickplayIntervalSec: 15,
			trickplayWidth: 480,
			maxBitrateMbps: 12,
			tempDir: '/var/tmp/cinesessions'
		};
		const res = await callPut(update);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({
			success: true,
			...update,
			resolvedTempDir: '/var/tmp/cinesessions'
		});

		invalidatePlaybackSettingsCache();
		const reread = await (await callGet()).json();
		expect(reread).toMatchObject(update);
	});

	it('refuses anything but a render node for VA-API', async () => {
		for (const transcodeVaapiDevice of ['/dev/dri/card0', '/etc/passwd', 'renderD128,x']) {
			await expect(callPut({ transcodeVaapiDevice })).rejects.toThrow('Validation failed');
		}
	});

	it('refuses trickplay values outside the schema bounds', async () => {
		await expect(callPut({ trickplayIntervalSec: 1 })).rejects.toThrow('Validation failed');
		await expect(callPut({ trickplayWidth: 1000 })).rejects.toThrow('Validation failed');
	});
});
