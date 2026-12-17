import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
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

const { POST } = await import('./+server');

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

beforeEach(async () => {
	clearTestDb(testDb);

	await testDb.db.insert(rootFolders).values({
		id: ROOT_FOLDER_ID,
		name: 'Movies',
		path: '/movies',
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
		path: ''
	});

	await testDb.db.insert(movieFiles).values([
		{
			id: FULL_FILE_ID,
			movieId: MOVIE_ID,
			relativePath: 'Full.mkv',
			size: 1000,
			mediaInfo: summary({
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

afterAll(() => {
	destroyTestDb(testDb);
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

	it('direct plays a compatible MKV on webOS and wires the Range route', async () => {
		const res = await callStart({ fileId: FULL_FILE_ID, profileId: 'webos' });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.method).toBe('direct');
		expect(body.reasons).toEqual([]);
		expect(body.playable).toBe(true);
		expect(body.url).toBe(`/api/streaming/library/movie/${FULL_FILE_ID}`);
		expect(body.protocol).toBe('http');
		expect(body.container).toBe('mkv');
		expect(body.approximate).toBe(false);
		expect(body.plan.video.action).toBe('copy');
		expect(body.plan.audio).toMatchObject({ trackIndex: 1, action: 'copy', sourceCodec: 'eac3' });
		expect(body.plan.subtitle).toEqual({ trackIndex: 2, delivery: 'sidecar', codec: 'subrip' });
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
	});

	it('returns a transcode decision without a URL on the web profile', async () => {
		const res = await callStart({ fileId: HEVC_FILE_ID, profileId: 'web' });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.method).toBe('transcode');
		expect(body.playable).toBe(false);
		expect(body.url).toBeNull();
		expect(body.protocol).toBe('hls');
		expect(body.reasons).toEqual([
			'container-unsupported',
			'video-codec-unsupported',
			'audio-codec-unsupported'
		]);
		expect(body.plan.video).toMatchObject({ action: 'transcode', targetCodec: 'h264' });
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

		const skipped = await callStart({
			fileId: PGS_FILE_ID,
			profileId: 'webos',
			subtitleTrackIndex: null
		});
		const skippedBody = await skipped.json();
		expect(skippedBody.method).toBe('direct');
		expect(skippedBody.playable).toBe(true);
		expect(skippedBody.plan.subtitle).toEqual({
			trackIndex: null,
			delivery: 'none',
			codec: undefined
		});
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
