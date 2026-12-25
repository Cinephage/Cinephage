import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequestEvent } from '../../../../../../test/api-helper';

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

const managerMock = vi.hoisted(() => ({
	get: vi.fn(),
	touch: vi.fn(),
	waitForPlaylist: vi.fn(),
	getVodPlaylist: vi.fn(),
	waitForInitSegment: vi.fn(),
	waitForSegment: vi.fn(),
	getSubtitleVtt: vi.fn()
}));

vi.mock('#lib/server/playback/manager.js', () => ({
	getPlaybackManager: () => managerMock
}));

const { GET } = await import('./+server');

let tempDir = '';
let mediaFile = '';

const session = {
	id: 'sess-1',
	userId: 'test-user-user',
	kind: 'movie' as const,
	fileId: 'f1',
	method: 'transcode' as const,
	startPositionSec: 0,
	durationSec: 3600,
	status: 'running' as const,
	error: null,
	createdAt: 1,
	lastAccessAt: 1
};

async function callGet(
	file: string,
	auth: 'admin' | 'user' | false = 'user',
	sessionId = 'sess-1'
): Promise<Response> {
	const request = new Request(`http://localhost/api/playback/session/${sessionId}/${file}`);
	const params = { sessionId, file: file.split('?')[0] };
	return GET(createRequestEvent(request, params, { auth }) as any);
}

beforeAll(() => {
	tempDir = mkdtempSync(join(tmpdir(), 'pb-session-route-'));
	mediaFile = join(tempDir, 'seg_00000.m4s');
	writeFileSync(mediaFile, 'segment-bytes');
});

afterAll(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
	managerMock.get.mockReset();
	managerMock.touch.mockReset();
	managerMock.get.mockReturnValue(session);
	managerMock.waitForPlaylist.mockReset();
	managerMock.getVodPlaylist.mockReset();
	managerMock.waitForInitSegment.mockReset();
	managerMock.waitForSegment.mockReset();
	managerMock.getSubtitleVtt.mockReset();
});

describe('GET /api/playback/session/[sessionId]/[...file]', () => {
	it('requires a signed-in user', async () => {
		expect((await callGet('main.m3u8', false)).status).toBe(401);
	});

	it('returns 404 for an unknown session and 403 for another user', async () => {
		managerMock.get.mockReturnValueOnce(null);
		const missing = await callGet('main.m3u8');
		expect(missing.status).toBe(404);
		expect((await missing.json()).code).toBe('SESSION_NOT_FOUND');

		managerMock.get.mockReturnValueOnce({ ...session, userId: 'someone-else' });
		const forbidden = await callGet('main.m3u8');
		expect(forbidden.status).toBe(403);
		expect(managerMock.touch).not.toHaveBeenCalled();
	});

	it('serves the VOD media playlist and touches the session', async () => {
		managerMock.waitForPlaylist.mockResolvedValue({ ok: true, text: '#EXTM3U\n' });
		managerMock.getVodPlaylist.mockReturnValue({
			ok: true,
			text: '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:3.000000,\nseg_00000.m4s\n#EXT-X-ENDLIST\n'
		});
		const res = await callGet('main.m3u8');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('application/vnd.apple.mpegurl');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		const body = await res.text();
		expect(body).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
		expect(body).toContain('seg_00000.m4s');
		expect(managerMock.touch).toHaveBeenCalledWith('sess-1');
	});

	it('passes through getVodPlaylist failures', async () => {
		managerMock.waitForPlaylist.mockResolvedValue({ ok: true, text: '#EXTM3U\n' });
		managerMock.getVodPlaylist.mockReturnValue({
			ok: false,
			status: 503,
			code: 'PLAYLIST_NOT_READY',
			error: 'Playlist is not ready'
		});
		const res = await callGet('main.m3u8');
		expect(res.status).toBe(503);
		expect((await res.json()).code).toBe('PLAYLIST_NOT_READY');
	});

	it('passes through manager wait failures with their status and code', async () => {
		managerMock.waitForPlaylist.mockResolvedValue({
			ok: false,
			status: 502,
			code: 'TRANSCODE_FAILED',
			error: 'ffmpeg exited with code 1'
		});
		const res = await callGet('main.m3u8');
		expect(res.status).toBe(502);
		const body = await res.json();
		expect(body.code).toBe('TRANSCODE_FAILED');
		expect(body.error).toBe('ffmpeg exited with code 1');
	});

	it('serves the init segment and media segments as files', async () => {
		managerMock.waitForInitSegment.mockResolvedValue({ ok: true, filePath: mediaFile });
		const init = await callGet('init.mp4');
		expect(init.status).toBe(200);
		expect(init.headers.get('Content-Type')).toBe('video/mp4');
		expect(await init.text()).toBe('segment-bytes');

		managerMock.waitForSegment.mockResolvedValue({ ok: true, filePath: mediaFile });
		const segment = await callGet('seg_00000.m4s');
		expect(segment.status).toBe(200);
		expect(segment.headers.get('Content-Type')).toBe('video/iso.segment');
		expect(segment.headers.get('Content-Length')).toBe('13');
		expect(await segment.text()).toBe('segment-bytes');
	});

	it('returns the manager status for missing segments', async () => {
		managerMock.waitForSegment.mockResolvedValue({
			ok: false,
			status: 404,
			code: 'SEGMENT_NOT_FOUND',
			error: 'seg_00099.m4s was not produced'
		});
		const res = await callGet('seg_00099.m4s');
		expect(res.status).toBe(404);
		expect((await res.json()).code).toBe('SEGMENT_NOT_FOUND');
	});

	it('serves subtitle sidecars as WebVTT and surfaces conversion failures', async () => {
		managerMock.getSubtitleVtt.mockResolvedValue({
			ok: true,
			text: 'WEBVTT\n\n00:00.000 --> 00:02.000\nHi\n'
		});
		const ok = await callGet('sub_2.vtt');
		expect(ok.status).toBe(200);
		expect(ok.headers.get('Content-Type')).toContain('text/vtt');
		expect(await ok.text()).toContain('WEBVTT');
		expect(managerMock.getSubtitleVtt).toHaveBeenLastCalledWith('sess-1', 2, undefined);
		await callGet('sub_2.vtt?at=61.5');
		expect(managerMock.getSubtitleVtt).toHaveBeenLastCalledWith('sess-1', 2, 61.5);
		await callGet('sub_2.vtt?at=soon');
		expect(managerMock.getSubtitleVtt).toHaveBeenLastCalledWith('sess-1', 2, undefined);

		managerMock.getSubtitleVtt.mockResolvedValueOnce({
			ok: false,
			status: 422,
			code: 'SUBTITLE_UNAVAILABLE',
			error: 'bitmap subtitles cannot be converted'
		});
		const failed = await callGet('sub_5.vtt');
		expect(failed.status).toBe(422);
		expect((await failed.json()).code).toBe('SUBTITLE_UNAVAILABLE');
	});

	it('rejects unknown and nested session file names', async () => {
		expect((await callGet('secret.txt')).status).toBe(404);
		expect((await callGet('dir/main.m3u8')).status).toBe(404);
	});
});
