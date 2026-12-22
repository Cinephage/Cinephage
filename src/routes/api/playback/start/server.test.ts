import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	createTestDb,
	destroyTestDb,
	clearTestDb,
	type TestDatabase
} from '../../../../test/db-helper';
import { createRequest, createRequestEvent } from '../../../../test/api-helper';
import { rootFolders, movies, movieFiles, series, episodeFiles } from '#lib/server/db/schema.js';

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

vi.mock('#lib/server/filesystem/path-guard.js', () => ({
	isPathInsideManagedRoot: vi.fn().mockResolvedValue(true)
}));

const managerMock = vi.hoisted(() => ({
	createSession: vi.fn(),
	stop: vi.fn(),
	get: vi.fn(),
	touch: vi.fn()
}));

vi.mock('#lib/server/playback/manager.js', () => ({
	getPlaybackManager: () => managerMock
}));

const probeMock = vi.hoisted(() => ({ resolveStreamInventory: vi.fn() }));

vi.mock('#lib/server/playback/stream-probe.js', () => ({
	resolveStreamInventory: probeMock.resolveStreamInventory
}));

const keyframeMock = vi.hoisted(() => ({ findKeyframeAtOrBefore: vi.fn() }));

vi.mock('#lib/server/playback/keyframes.js', () => ({
	findKeyframeAtOrBefore: keyframeMock.findKeyframeAtOrBefore,
	REMUX_SEEK_CUSHION_SEC: 0.2
}));

const audioMock = vi.hoisted(() => ({ audioStartsLate: vi.fn() }));

vi.mock('#lib/server/playback/audio-start.js', () => ({
	audioStartsLate: audioMock.audioStartsLate
}));

const chaptersMock = vi.hoisted(() => ({ resolveMediaChapters: vi.fn() }));

const h264Mock = vi.hoisted(() => ({ h264RestartPoint: vi.fn() }));
vi.mock('#lib/server/playback/h264-start.js', () => h264Mock);

vi.mock('#lib/server/library/chapters.js', () => ({
	resolveMediaChapters: chaptersMock.resolveMediaChapters
}));

const { POST } = await import('./+server');

const TEST_DIR = join(tmpdir(), `cinephage-playback-start-test-${process.pid}`);
const ROOT_FOLDER_ID = 'rf-playback-1';
const MOVIE_ID = 'movie-playback-1';
const SERIES_ID = 'series-playback-1';
const FULL_FILE_ID = 'mf-full';
const PGS_FILE_ID = 'mf-pgs';
const HEVC_FILE_ID = 'mf-hevc';
const LEGACY_FILE_ID = 'mf-legacy';
const STRM_FILE_ID = 'mf-strm';
const EPISODE_FILE_ID = 'ef-1';

type MovieMediaInfo = NonNullable<typeof movieFiles.$inferInsert.mediaInfo>;

function summary(overrides: Partial<MovieMediaInfo> = {}): MovieMediaInfo {
	return {
		containerFormat: 'matroska,webm',
		videoCodec: 'H.264',
		videoBitDepth: 8,
		width: 1920,
		height: 1080,
		fps: 24,
		runtime: 3600,
		audioCodec: 'AAC',
		audioChannels: 2,
		...overrides
	};
}

async function callStart(
	body: unknown,
	auth: 'admin' | 'user' | false = 'user'
): Promise<Response> {
	const request = createRequest('POST', body, { url: 'http://localhost/api/playback/start' });
	return POST(createRequestEvent(request, {}, { auth }) as any);
}

let sessionCounter = 0;

beforeAll(() => {
	mkdirSync(TEST_DIR, { recursive: true });
	for (const name of [
		'Full.mkv',
		'Pgs.mkv',
		'Hevc.mkv',
		'Legacy.mkv',
		'Remote.strm',
		'S01E01.mp4'
	]) {
		writeFileSync(join(TEST_DIR, name), 'x');
	}
});

afterAll(() => {
	rmSync(TEST_DIR, { recursive: true, force: true });
	destroyTestDb(testDb);
});

beforeEach(async () => {
	clearTestDb(testDb);
	sessionCounter = 0;
	probeMock.resolveStreamInventory.mockReset();
	// Simulates an unprobeable legacy row: the summary inventory survives.
	probeMock.resolveStreamInventory.mockImplementation(
		async (_path: string, _rel: string, _size: number, fallback: unknown) => fallback
	);
	audioMock.audioStartsLate.mockReset();
	audioMock.audioStartsLate.mockResolvedValue(false);
	keyframeMock.findKeyframeAtOrBefore.mockReset();
	keyframeMock.findKeyframeAtOrBefore.mockResolvedValue(null);
	h264Mock.h264RestartPoint.mockReset();
	h264Mock.h264RestartPoint.mockImplementation(async (_path: string, at: number) => at);
	chaptersMock.resolveMediaChapters.mockReset();
	chaptersMock.resolveMediaChapters.mockImplementation(
		async (_path: string, _size: number, mediaInfo: { chapters?: unknown } | null) =>
			Array.isArray(mediaInfo?.chapters) ? mediaInfo.chapters : []
	);
	managerMock.createSession.mockReset();
	managerMock.createSession.mockImplementation(async (input: any) => {
		sessionCounter += 1;
		return {
			ok: true,
			session: {
				id: `pb_test_${sessionCounter}`,
				userId: input.userId,
				kind: input.kind,
				fileId: input.fileId,
				method: input.decision.method,
				startPositionSec: input.decision.method === 'direct' ? 0 : input.startPositionSec,
				durationSec: input.durationSec,
				status: input.decision.method === 'direct' ? 'idle' : 'running',
				error: null,
				createdAt: Date.now(),
				lastAccessAt: Date.now()
			}
		};
	});

	await testDb.db.insert(rootFolders).values({
		id: ROOT_FOLDER_ID,
		name: 'Movies',
		path: TEST_DIR,
		mediaType: 'movie'
	});
	await testDb.db.insert(movies).values({
		id: MOVIE_ID,
		tmdbId: 100,
		title: 'Playback Movie',
		path: '',
		rootFolderId: ROOT_FOLDER_ID
	});
	await testDb.db.insert(series).values({
		id: SERIES_ID,
		tmdbId: 200,
		title: 'Playback Show',
		path: '',
		rootFolderId: ROOT_FOLDER_ID
	});

	await testDb.db.insert(movieFiles).values([
		{
			id: FULL_FILE_ID,
			movieId: MOVIE_ID,
			relativePath: 'Full.mkv',
			size: 1000,
			mediaInfo: summary({
				chapters: [
					{ index: 0, title: 'Opening', startSec: 0, endSec: 120 },
					{ index: 1, title: 'Credits', startSec: 120, endSec: 3600 }
				],
				streams: {
					container: 'mkv',
					durationSec: 3600,
					bitrate: 8_000_000,
					video: { index: 0, codec: 'h264', bitDepth: 8, width: 1920, height: 1080, fps: 24 },
					audio: [
						{
							index: 1,
							codec: 'eac3',
							channels: 6,
							language: 'eng',
							default: true,
							forced: false
						}
					],
					subtitle: [{ index: 2, codec: 'subrip', language: 'eng', default: true, forced: false }]
				}
			})
		},
		{
			id: PGS_FILE_ID,
			movieId: MOVIE_ID,
			relativePath: 'Pgs.mkv',
			size: 1000,
			mediaInfo: summary({
				streams: {
					container: 'mkv',
					durationSec: 3600,
					video: { index: 0, codec: 'h264', bitDepth: 8, width: 1920, height: 1080, fps: 24 },
					audio: [{ index: 1, codec: 'aac', channels: 2, default: true, forced: false }],
					subtitle: [{ index: 2, codec: 'hdmv_pgs_subtitle', default: true, forced: false }]
				}
			})
		},
		{
			id: HEVC_FILE_ID,
			movieId: MOVIE_ID,
			relativePath: 'Hevc.mkv',
			size: 1000,
			mediaInfo: summary({
				streams: {
					container: 'mkv',
					durationSec: 3600,
					video: { index: 0, codec: 'hevc', bitDepth: 10, width: 1920, height: 1080, fps: 24 },
					audio: [{ index: 1, codec: 'eac3', channels: 6, default: true, forced: false }],
					subtitle: []
				}
			})
		},
		{
			id: LEGACY_FILE_ID,
			movieId: MOVIE_ID,
			relativePath: 'Legacy.mkv',
			size: 1000,
			mediaInfo: summary()
		},
		{
			id: STRM_FILE_ID,
			movieId: MOVIE_ID,
			relativePath: 'Remote.strm',
			size: 100,
			mediaInfo: summary({ containerFormat: 'strm', videoCodec: 'HLS' })
		}
	]);

	await testDb.db.insert(episodeFiles).values({
		id: EPISODE_FILE_ID,
		seriesId: SERIES_ID,
		seasonNumber: 1,
		relativePath: 'S01E01.mp4',
		size: 1000,
		mediaInfo: summary({
			containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
			streams: {
				container: 'mp4',
				durationSec: 2700,
				video: { index: 0, codec: 'h264', bitDepth: 8, width: 1920, height: 1080, fps: 24 },
				audio: [{ index: 1, codec: 'aac', channels: 2, default: true, forced: false }],
				subtitle: []
			}
		})
	});
});

describe('POST /api/playback/start', () => {
	it('requires a signed-in user', async () => {
		const res = await callStart({ fileId: FULL_FILE_ID, profileId: 'webos' }, false);
		expect(res.status).toBe(401);
	});

	it('rejects an invalid body and unknown fields', async () => {
		const res = await callStart({ fileId: '', profileId: 'webos' });
		expect(res.status).toBe(400);
		const parsed = await res.json();
		expect(parsed.error).toBe('Invalid playback request');
	});

	it('rejects an unknown profileId and requires a profile', async () => {
		const unknown = await callStart({ fileId: FULL_FILE_ID, profileId: 'dreamcast' });
		expect(unknown.status).toBe(400);
		expect((await unknown.json()).error).toContain('Unknown profileId');

		const missing = await callStart({ fileId: FULL_FILE_ID });
		expect(missing.status).toBe(400);
		expect((await missing.json()).error).toBe('profile or profileId is required');
	});

	it('rejects sending both profile and profileId', async () => {
		const res = await callStart({
			fileId: FULL_FILE_ID,
			profileId: 'webos',
			profile: { directPlay: [] }
		});
		expect(res.status).toBe(400);
	});

	it('returns 404 for an unknown fileId', async () => {
		const res = await callStart({ fileId: 'nope', profileId: 'webos' });
		expect(res.status).toBe(404);
	});

	it('direct plays a compatible MKV on webOS, mints a session and wires the Range route', async () => {
		const res = await callStart({ fileId: FULL_FILE_ID, profileId: 'webos' });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.sessionId).toBe('pb_test_1');
		expect(body.method).toBe('direct');
		expect(body.reasons).toEqual([]);
		expect(body.playable).toBe(true);
		expect(body.url).toBe(`/api/streaming/library/movie/${FULL_FILE_ID}`);
		expect(body.protocol).toBe('http');
		expect(body.container).toBe('mkv');
		expect(body.approximate).toBe(false);
		expect(body.startPositionSec).toBe(0);
		expect(body.chapters).toEqual([
			{ index: 0, title: 'Opening', startSec: 0, endSec: 120 },
			{ index: 1, title: 'Credits', startSec: 120, endSec: 3600 }
		]);
		expect(body.plan.video.action).toBe('copy');
		expect(body.plan.audio).toMatchObject({ trackIndex: 1, action: 'copy', sourceCodec: 'eac3' });
		expect(body.plan.subtitle).toEqual({
			trackIndex: 2,
			delivery: 'sidecar',
			codec: 'subrip',
			sidecarUrl: '/api/playback/session/pb_test_1/sub_2.vtt'
		});
		expect(body.tracks.audio).toHaveLength(1);
		expect(body.tracks.subtitle).toEqual([
			{
				index: 2,
				codec: 'subrip',
				language: 'eng',
				title: null,
				default: true,
				forced: false
			}
		]);
		// Direct play passes no source path to the job manager's ffmpeg path.
		expect(managerMock.createSession).toHaveBeenCalledWith(
			expect.objectContaining({
				fileId: FULL_FILE_ID,
				sourcePath: join(TEST_DIR, 'Full.mkv'),
				videoStreamIndex: 0,
				subtitleStreamIndexes: [2],
				startPositionSec: 0
			})
		);
	});

	it('starts a transcode session and returns the session playlist URL on the web profile', async () => {
		const res = await callStart({ fileId: HEVC_FILE_ID, profileId: 'web' });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.sessionId).toBe('pb_test_1');
		expect(body.method).toBe('transcode');
		expect(body.playable).toBe(true);
		expect(body.url).toBe('/api/playback/session/pb_test_1/main.m3u8');
		expect(body.protocol).toBe('hls');
		expect(body.startPositionSec).toBe(0);
		expect(body.reasons).toEqual([
			'container-unsupported',
			'video-codec-unsupported',
			'audio-codec-unsupported'
		]);
		expect(body.plan.video).toMatchObject({ action: 'transcode', targetCodec: 'h264' });
		expect(body.plan.subtitle.sidecarUrl).toBeNull();
		expect(managerMock.createSession.mock.calls[0][0].subtitleStreamIndexes).toEqual([]);
	});

	it('forwards positionSec as the HLS job seek offset and clamps it to the duration', async () => {
		const mid = await callStart({ fileId: HEVC_FILE_ID, profileId: 'web', positionSec: 1234 });
		expect((await mid.json()).startPositionSec).toBe(1234);
		expect(managerMock.createSession.mock.calls[0][0].startPositionSec).toBe(1234);

		const far = await callStart({ fileId: HEVC_FILE_ID, profileId: 'web', positionSec: 99_999 });
		expect((await far.json()).startPositionSec).toBe(3599);
		expect(managerMock.createSession.mock.calls[1][0].startPositionSec).toBe(3599);

		// Direct play never starts a job, so the position is not forwarded.
		const direct = await callStart({ fileId: FULL_FILE_ID, profileId: 'webos', positionSec: 500 });
		expect((await direct.json()).startPositionSec).toBe(0);
	});

	it('surfaces transcode capacity and disabled errors from the session manager', async () => {
		managerMock.createSession.mockResolvedValueOnce({
			ok: false,
			status: 429,
			code: 'TRANSCODE_BUSY',
			error: 'All 1 transcoder slot(s) are in use'
		});
		const busy = await callStart({ fileId: HEVC_FILE_ID, profileId: 'web' });
		expect(busy.status).toBe(429);
		expect(busy.headers.get('Retry-After')).toBe('5');
		expect((await busy.json()).code).toBe('TRANSCODE_BUSY');

		managerMock.createSession.mockResolvedValueOnce({
			ok: false,
			status: 503,
			code: 'PLAYBACK_DISABLED',
			error: 'Transcoding is disabled in server settings'
		});
		const disabled = await callStart({ fileId: HEVC_FILE_ID, profileId: 'web' });
		expect(disabled.status).toBe(503);
		expect((await disabled.json()).code).toBe('PLAYBACK_DISABLED');
	});

	it('accepts a client-built profile object and lets it change the answer to direct play', async () => {
		const transcript = await callStart({
			fileId: HEVC_FILE_ID,
			profile: {
				directPlay: [{ type: 'video', container: 'mkv', videoCodec: 'hevc', audioCodec: 'eac3' }],
				video: [{ codec: 'hevc', maxBitDepth: 10 }],
				audio: [{ codec: 'eac3', maxChannels: 6 }]
			}
		});
		expect(transcript.status).toBe(200);
		const body = await transcript.json();
		expect(body.method).toBe('direct');
		expect(body.playable).toBe(true);
		expect(body.reasons).toEqual([]);
	});

	it('burns in a PGS subtitle on webOS unless subtitles are disabled for the request', async () => {
		const burned = await callStart({ fileId: PGS_FILE_ID, profileId: 'webos' });
		const burnedBody = await burned.json();
		expect(burnedBody.method).toBe('transcode');
		expect(burnedBody.reasons).toEqual(['subtitle-burn-in-required']);
		expect(burnedBody.plan.subtitle.delivery).toBe('burn-in');
		expect(burnedBody.url).toBe('/api/playback/session/pb_test_1/main.m3u8');
		expect(burnedBody.plan.subtitle.sidecarUrl).toBeNull();

		const skipped = await callStart({
			fileId: PGS_FILE_ID,
			profileId: 'webos',
			subtitleTrackIndex: null
		});
		const skippedBody = await skipped.json();
		expect(skippedBody.method).toBe('direct');
		expect(skippedBody.playable).toBe(true);
		expect(skippedBody.plan.subtitle).toMatchObject({ trackIndex: null, delivery: 'none' });
	});

	it('rejects unknown explicit track indexes', async () => {
		const audio = await callStart({
			fileId: FULL_FILE_ID,
			profileId: 'webos',
			audioTrackIndex: 99
		});
		expect(audio.status).toBe(400);
		expect((await audio.json()).error).toBe('Unknown audioTrackIndex');

		const subtitle = await callStart({
			fileId: FULL_FILE_ID,
			profileId: 'webos',
			subtitleTrackIndex: 99
		});
		expect(subtitle.status).toBe(400);
		expect((await subtitle.json()).error).toBe('Unknown subtitleTrackIndex');
	});

	it('falls back to the legacy summary for rows without a stream inventory', async () => {
		const res = await callStart({ fileId: LEGACY_FILE_ID, profileId: 'webos' });
		const body = await res.json();
		expect(body.method).toBe('direct');
		expect(body.approximate).toBe(true);
		expect(body.playable).toBe(true);
		expect(body.chapters).toEqual([]);
	});

	it('refuses a remux/transcode for a legacy row that still could not be probed', async () => {
		// The legacy summary says MKV/H.264/AAC → web would remux, but the
		// synthetic 0:0 stream indexes must never reach ffmpeg.
		const res = await callStart({ fileId: LEGACY_FILE_ID, profileId: 'web' });
		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('NO_MEDIA_INFO');
		expect(managerMock.createSession).not.toHaveBeenCalled();
	});

	it('probes a legacy row on demand and uses the real stream inventory', async () => {
		probeMock.resolveStreamInventory.mockResolvedValueOnce({
			container: 'mkv',
			durationSec: 3600,
			video: { index: 0, codec: 'hevc', bitDepth: 10, width: 1920, height: 1080, fps: 24 },
			audio: [{ index: 2, codec: 'eac3', channels: 6, default: true, forced: false }],
			subtitle: []
		});
		const res = await callStart({ fileId: LEGACY_FILE_ID, profileId: 'web' });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.method).toBe('transcode');
		expect(body.approximate).toBe(false);
		expect(managerMock.createSession).toHaveBeenCalledWith(
			expect.objectContaining({
				videoStreamIndex: 0,
				decision: expect.objectContaining({
					audio: expect.objectContaining({ trackIndex: 2 })
				})
			})
		);
	});

	it('snaps a remux seek back to the keyframe the session really starts at', async () => {
		// FULL_FILE on the web profile copies H.264 and transcodes AC-3 → remux.
		keyframeMock.findKeyframeAtOrBefore.mockResolvedValueOnce(1190);
		const res = await callStart({
			fileId: FULL_FILE_ID,
			profileId: 'web',
			positionSec: 1234
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.method).toBe('remux');
		expect(body.startPositionSec).toBe(1190);
		expect(managerMock.createSession.mock.calls[0][0].startPositionSec).toBe(1190);
		expect(managerMock.createSession.mock.calls[0][0].seekPositionSec).toBeCloseTo(1190.2, 3);
	});

	it('starts an H.264 remux where a browser can, or re-encodes it', async () => {
		keyframeMock.findKeyframeAtOrBefore.mockResolvedValue(1190);
		h264Mock.h264RestartPoint.mockResolvedValueOnce(1184).mockResolvedValueOnce('none');
		const start = async () =>
			(await callStart({ fileId: FULL_FILE_ID, profileId: 'web', positionSec: 1234 })).json();
		expect(await start()).toMatchObject({ method: 'remux', startPositionSec: 1184 });
		expect(await start()).toMatchObject({ method: 'transcode', startPositionSec: 1234 });
	});

	it('forces a session on a direct-playable file when the client reports direct play failed', async () => {
		const res = await callStart({
			fileId: FULL_FILE_ID,
			profileId: 'webos',
			forceTranscode: true
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.method).toBe('remux');
		expect(body.reasons).toEqual(['direct-play-error']);
		expect(body.url).toBe('/api/playback/session/pb_test_1/main.m3u8');
	});

	it('converts a track that starts after the picture instead of copying it', async () => {
		const start = async () => {
			const res = await callStart({
				fileId: FULL_FILE_ID,
				profileId: 'webos',
				forceTranscode: true
			});
			return (await res.json()).plan;
		};
		expect((await start()).audio.action).toBe('copy');
		audioMock.audioStartsLate.mockResolvedValue(true);
		const plan = await start();
		expect(plan.audio.action).toBe('transcode');
		expect(plan.video.action).toBe('copy');
		expect(managerMock.createSession.mock.lastCall?.[0].decision.audio.action).toBe('transcode');
	});

	it('rejects .strm placeholders as not local files', async () => {
		const res = await callStart({ fileId: STRM_FILE_ID, profileId: 'webos' });
		expect(res.status).toBe(409);
		expect((await res.json()).code).toBe('NOT_LOCAL_FILE');
	});

	it('resolves episode files with the episode stream URL', async () => {
		const res = await callStart({ kind: 'episode', fileId: EPISODE_FILE_ID, profileId: 'web' });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.method).toBe('direct');
		expect(body.url).toBe(`/api/streaming/library/episode/${EPISODE_FILE_ID}`);
	});
});
