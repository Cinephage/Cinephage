import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequestEvent } from '../../../test/api-helper.js';
import { hub } from '#lib/server/realtime/hub.js';
import {
	createPlaybackContextService,
	setPlaybackContextService
} from '#lib/server/playback/context/index.js';

const devicesMock = vi.hoisted(() => ({
	requireDevice: vi.fn(),
	listDeviceViews: vi.fn(),
	broadcastDevices: vi.fn()
}));

vi.mock('#lib/server/devices/service.js', () => devicesMock);

const { GET } = await import('./+server.js');

function event(url: string, auth: 'admin' | 'user' | false = 'user') {
	const request = new Request(url, { method: 'GET' });
	return createRequestEvent(request, {}, { auth, url }) as never;
}

async function readUntil(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	predicate: (text: string) => boolean
): Promise<string> {
	const decoder = new TextDecoder();
	let text = '';
	for (let i = 0; i < 20 && !predicate(text); i++) {
		const chunk = await reader.read();
		if (chunk.done) break;
		text += decoder.decode(chunk.value, { stream: true });
	}
	return text;
}

beforeEach(() => {
	hub.reset();
	devicesMock.requireDevice.mockReset();
	devicesMock.listDeviceViews.mockReset();
	devicesMock.broadcastDevices.mockReset();
	devicesMock.requireDevice.mockImplementation(
		async (requestEvent: { url: URL; request: Request }, opts?: { allowQuery?: boolean }) => {
			const key =
				requestEvent.request.headers.get('x-cinephage-device') ||
				(opts?.allowQuery ? requestEvent.url.searchParams.get('device') : null);
			if (!key) {
				return {
					response: Response.json(
						{ error: 'Device required', code: 'DEVICE_REQUIRED' },
						{ status: 400 }
					)
				};
			}
			return {
				device: {
					id: 'dev-1',
					userId: 'test-user-user',
					deviceKey: key,
					name: 'Living TV',
					type: 'tv',
					platform: 'webos',
					appVersion: null,
					createdAt: '2026-01-01T00:00:00.000Z',
					lastSeenAt: '2026-01-01T00:00:00.000Z'
				}
			};
		}
	);
	devicesMock.listDeviceViews.mockResolvedValue([
		{
			id: 'dev-1',
			name: 'Living TV',
			type: 'tv',
			platform: 'webos',
			appVersion: null,
			lastSeenAt: '2026-01-01T00:00:00.000Z',
			online: true,
			current: true
		}
	]);
	devicesMock.broadcastDevices.mockImplementation(async (userId: string) => {
		hub.sendToUser(userId, 'devices', { devices: [] });
	});
	setPlaybackContextService(createPlaybackContextService({ sweepIntervalMs: 0, hub }));
});

afterEach(() => {
	setPlaybackContextService(null);
	hub.reset();
});

describe('GET /api/stream', () => {
	it('rejects unauthenticated and device-less requests', async () => {
		expect(
			(await GET(event('http://localhost/api/stream?device=device-key-1234', false))).status
		).toBe(401);
		const missing = await GET(event('http://localhost/api/stream'));
		expect(missing.status).toBe(400);
		expect(((await missing.json()) as { code: string }).code).toBe('DEVICE_REQUIRED');
	});

	it('registers the connection, sends hello and devices events, and cleans up on cancel', async () => {
		const res = await GET(event('http://localhost/api/stream?device=device-key-1234'));
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('text/event-stream');
		expect(hub.isOnline('dev-1')).toBe(true);

		const reader = res.body!.getReader();
		const text = await readUntil(
			reader,
			(value) => value.includes('event: hello') && value.includes('event: devices')
		);
		expect(text).toContain('event: connected');
		expect(text).toContain('event: hello');
		expect(text).toContain('"deviceId":"dev-1"');
		expect(text).toContain('"devices":[');
		expect(text).toContain('"playbacks":[]');
		expect(text).toContain('event: devices');

		await reader.cancel();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(hub.isOnline('dev-1')).toBe(false);
	});
});
